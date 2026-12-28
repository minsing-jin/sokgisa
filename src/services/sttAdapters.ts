import type { AppSettings, SttProviderId } from '../types/meeting';

export interface SttEvent {
  text: string;
  isFinal: boolean;
  confidence: number;
  speakerKey?: number;
  timestampSec: number;
}

export interface DemoWord {
  word: string;
  start: number;
  end: number;
  probability?: number;
}

export interface DemoSegment {
  start: number;
  end: number;
  text: string;
  confidence: number;
  speakerKey?: number;
  words?: DemoWord[];
}

export interface SttAdapter {
  readonly id: SttProviderId;
  start(callbacks: {
    onEvent: (ev: SttEvent) => void;
    onError: (message: string) => void;
    onStatus: (status: string) => void;
  }): Promise<void>;
  updateContextTerms(terms: string[]): void;
  stop(): void;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: {
    resultIndex: number;
    results: ArrayLike<{
      isFinal: boolean;
      0: { transcript: string; confidence: number };
    }>;
  }) => void) | null;
  onerror: ((ev: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

const FALLBACK_SOTA_DEMO: DemoSegment[] = [
  {
    start: 1,
    end: 5,
    speakerKey: 1,
    confidence: 0.94,
    text: '2분기 인프라 예산 회의 시작하겠습니다. 지난주 백본단 BGP 장애 건부터 짚겠습니다.',
  },
  {
    start: 6,
    end: 12,
    speakerKey: 2,
    confidence: 0.72,
    text: '어제 백본단 BGP 세션 플랩핑으로 트래픽 우회 처리했고요. 다만 원거리 회선 이슈가 남아 있습니다.',
  },
  {
    start: 13,
    end: 19,
    speakerKey: 1,
    confidence: 0.92,
    text: '2분기 예산은 2억 원으로 동결하고 신규 서버 증설은 이번 분기 보류로 정리하겠습니다.',
  },
  {
    start: 20,
    end: 26,
    speakerKey: 2,
    confidence: 0.89,
    text: '금요일 오후 3시까지 백본단 BGP 점검 완료해서 팀에 공유드리겠습니다.',
  },
];

/**
 * 2026 Korean SOTA STT Adapter Registry:
 * - `soniox`         : #1 Korean streaming STT (stt-rt-v6, 4.2% CER, 27ms finalize, diarization + context)
 * - `elevenlabs`     : #2 Korean streaming STT (Scribe v2 Realtime, 4.5% CER)
 * - `openai`         : OpenAI Realtime Transcription (gpt-4o-transcribe, 4.9% CER)
 * - `whisperlivekit` : Self-hosted local SOTA (WhisperLiveKit / Nemotron-3-Diarization + Qwen3-ASR / Transcribe 2)
 * - `webspeech`      : Free zero-key browser fallback
 * - `demo`           : Real local Whisper large-v3-turbo 3-min hearing audio when present, else fallback
 */
export function createSttAdapter(
  settings: AppSettings,
  stream: MediaStream | null,
  getElapsedSec: () => number,
  demoSegments?: DemoSegment[],
): SttAdapter {
  switch (settings.provider) {
    case 'soniox':
      return new SonioxRealtimeAdapter(settings, stream, getElapsedSec);
    case 'elevenlabs':
      return new ElevenLabsScribeAdapter(settings, stream, getElapsedSec);
    case 'openai':
      return new OpenAiTranscribeAdapter(settings, stream, getElapsedSec);
    case 'whisperlivekit':
      return new WhisperLiveKitAdapter(settings, stream, getElapsedSec);
    case 'webspeech':
      return new WebSpeechAdapter(settings.language, getElapsedSec);
    case 'demo':
    default:
      return new DemoSttAdapter(getElapsedSec, demoSegments ?? FALLBACK_SOTA_DEMO);
  }
}

class DemoSttAdapter implements SttAdapter {
  readonly id: SttProviderId = 'demo';
  private pollId: number | null = null;

  constructor(
    private readonly getElapsedSec: () => number,
    private readonly segments: DemoSegment[],
  ) {}

  async start({
    onEvent,
    onStatus,
  }: {
    onEvent: (ev: SttEvent) => void;
    onError: (message: string) => void;
    onStatus: (status: string) => void;
  }): Promise<void> {
    onStatus('Whisper large-v3-turbo 실전 데모');
    const STREAM_LAG_SEC = 0.45;
    const emittedFinal = new Set<number>();
    let lastInterimText = '';

    const initialSec = this.getElapsedSec();
    this.segments.forEach((seg, idx) => {
      if (seg.end < initialSec - 0.5) emittedFinal.add(idx);
    });

    this.pollId = window.setInterval(() => {
      const now = this.getElapsedSec();
      for (let i = 0; i < this.segments.length; i++) {
        if (emittedFinal.has(i)) continue;
        const seg = this.segments[i];
        if (now >= seg.end + STREAM_LAG_SEC) {
          if (now - seg.end > 8) {
            emittedFinal.add(i);
            continue;
          }
          emittedFinal.add(i);
          lastInterimText = '';
          onEvent({
            text: seg.text,
            isFinal: true,
            confidence: seg.confidence,
            speakerKey: seg.speakerKey,
            timestampSec: Math.floor(seg.start),
          });
        } else if (now >= seg.start + STREAM_LAG_SEC) {
          // Reveal ONLY words whose spoken end-time has already passed (+ ASR lag)
          let partial = '';
          if (seg.words && seg.words.length > 0) {
            partial = seg.words
              .filter((w) => now >= w.end + STREAM_LAG_SEC)
              .map((w) => w.word)
              .join('')
              .trim();
          } else {
            const dur = Math.max(0.5, seg.end - seg.start);
            const frac = Math.max(0, Math.min(1, (now - seg.start - STREAM_LAG_SEC) / dur));
            const words = seg.text.split(/\s+/);
            const count = Math.floor(words.length * frac);
            partial = words.slice(0, count).join(' ');
          }
          if (partial && partial !== lastInterimText) {
            lastInterimText = partial;
            onEvent({
              text: partial,
              isFinal: false,
              confidence: seg.confidence,
              speakerKey: seg.speakerKey,
              timestampSec: Math.floor(seg.start),
            });
          }
          break; // only stream the active segment
        }
      }
    }, 100);
  }

  updateContextTerms(): void {}

  stop(): void {
    if (this.pollId !== null) {
      window.clearInterval(this.pollId);
      this.pollId = null;
    }
  }
}

/**
 * Soniox Real-Time WebSocket API (`stt-rt-v6` / `stt-rt-v5` — #1 Korean CER 4.2%).
 * Supports native streaming speaker diarization + custom domain context terms.
 */
class SonioxRealtimeAdapter implements SttAdapter {
  readonly id: SttProviderId = 'soniox';
  private ws: WebSocket | null = null;
  private audioCtx: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private contextTerms: string[] = [];

  constructor(
    private readonly settings: AppSettings,
    private readonly stream: MediaStream | null,
    private readonly getElapsedSec: () => number,
  ) {}

  async start({
    onEvent,
    onError,
    onStatus,
  }: {
    onEvent: (ev: SttEvent) => void;
    onError: (message: string) => void;
    onStatus: (status: string) => void;
  }): Promise<void> {
    if (!this.settings.sonioxApiKey.trim()) {
      onError('Soniox API 키를 입력해 주세요. (2026 한국어 실시간 1위 · CER 4.2%)');
      return;
    }
    if (!this.stream) {
      onError('마이크 오디오 스트림이 필요합니다.');
      return;
    }

    const ws = new WebSocket('wss://stt-rt.soniox.com/transcribe-websocket');
    this.ws = ws;

    ws.onopen = () => {
      onStatus('Soniox stt-rt-v6 연결됨');
      ws.send(
        JSON.stringify({
          api_key: this.settings.sonioxApiKey.trim(),
          model: 'stt-rt-v6',
          audio_format: 'pcm_s16le',
          sample_rate: 16000,
          num_channels: 1,
          language_hints: [this.settings.language, 'en'],
          enable_speaker_diarization: true,
          context: this.contextTerms.join(', '),
        }),
      );
      if (this.stream) this.pipePcm16(this.stream, ws);
    };

    ws.onmessage = (msg) => {
      try {
        const data = JSON.parse(String(msg.data)) as {
          error_message?: string;
          tokens?: Array<{
            text?: string;
            is_final?: boolean;
            confidence?: number;
            speaker?: string | number;
          }>;
        };
        if (data.error_message) {
          onError(`Soniox 오류: ${data.error_message}`);
          return;
        }
        const tokens = data.tokens ?? [];
        if (tokens.length === 0) return;

        const finalTokens = tokens.filter((t) => t.is_final);
        const interimTokens = tokens.filter((t) => !t.is_final);

        if (finalTokens.length > 0) {
          const text = finalTokens.map((t) => t.text ?? '').join('').trim();
          const avgConf =
            finalTokens.reduce((acc, t) => acc + (t.confidence ?? 0.9), 0) /
            finalTokens.length;
          const spRaw = finalTokens[0]?.speaker;
          const speakerKey =
            typeof spRaw === 'number'
              ? spRaw
              : Number(String(spRaw || '').replace(/\D/g, '')) || undefined;
          if (text) {
            onEvent({
              text,
              isFinal: true,
              confidence: avgConf,
              speakerKey,
              timestampSec: Math.floor(this.getElapsedSec()),
            });
          }
        } else if (interimTokens.length > 0) {
          const text = interimTokens.map((t) => t.text ?? '').join('').trim();
          if (text) {
            onEvent({
              text,
              isFinal: false,
              confidence: 0.85,
              timestampSec: Math.floor(this.getElapsedSec()),
            });
          }
        }
      } catch {
        // Ignore keepalive frames
      }
    };

    ws.onerror = () => onError('Soniox WebSocket 연결 실패 — API 키와 네트워크를 확인해 주세요.');
  }

  private pipePcm16(stream: MediaStream, ws: WebSocket): void {
    const ctx = new AudioContext({ sampleRate: 16000 });
    this.audioCtx = ctx;
    const source = ctx.createMediaStreamSource(stream);
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    this.processor = proc;
    proc.onaudioprocess = (ev) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const input = ev.inputBuffer.getChannelData(0);
      const pcm = new Int16Array(input.length);
      for (let i = 0; i < input.length; i++) {
        const s = Math.max(-1, Math.min(1, input[i]));
        pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      ws.send(pcm.buffer);
    };
    source.connect(proc);
    proc.connect(ctx.destination);
  }

  updateContextTerms(terms: string[]): void {
    this.contextTerms = terms;
  }

  stop(): void {
    this.processor?.disconnect();
    this.processor = null;
    if (this.audioCtx) {
      void this.audioCtx.close();
      this.audioCtx = null;
    }
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) {
      this.ws.close();
    }
    this.ws = null;
  }
}

/**
 * ElevenLabs Scribe v2 Realtime WebSocket (#2 Korean CER 4.5%).
 */
class ElevenLabsScribeAdapter implements SttAdapter {
  readonly id: SttProviderId = 'elevenlabs';
  private ws: WebSocket | null = null;
  private audioCtx: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;

  constructor(
    private readonly settings: AppSettings,
    private readonly stream: MediaStream | null,
    private readonly getElapsedSec: () => number,
  ) {}

  async start({
    onEvent,
    onError,
    onStatus,
  }: {
    onEvent: (ev: SttEvent) => void;
    onError: (message: string) => void;
    onStatus: (status: string) => void;
  }): Promise<void> {
    if (!this.settings.elevenLabsApiKey.trim()) {
      onError('ElevenLabs API 키를 입력해 주세요. (Scribe v2 Realtime · CER 4.5%)');
      return;
    }
    if (!this.stream) {
      onError('마이크 오디오 스트림이 필요합니다.');
      return;
    }

    const url = `wss://api.elevenlabs.io/v1/speech-to-text/realtime?model_id=scribe_v2_realtime&language_code=${encodeURIComponent(this.settings.language)}`;
    const ws = new WebSocket(url, ['xi-api-key', this.settings.elevenLabsApiKey.trim()]);
    this.ws = ws;

    ws.onopen = () => {
      onStatus('ElevenLabs Scribe v2 연결됨');
      if (!this.stream) return;
      const ctx = new AudioContext({ sampleRate: 16000 });
      this.audioCtx = ctx;
      const src = ctx.createMediaStreamSource(this.stream);
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      this.processor = proc;
      proc.onaudioprocess = (ev) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const input = ev.inputBuffer.getChannelData(0);
        const pcm = new Int16Array(input.length);
        for (let i = 0; i < input.length; i++) {
          const s = Math.max(-1, Math.min(1, input[i]));
          pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
        }
        const bytes = new Uint8Array(pcm.buffer);
        let bin = '';
        for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        ws.send(JSON.stringify({ message_type: 'input_audio_chunk', audio_base_64: btoa(bin) }));
      };
      src.connect(proc);
      proc.connect(ctx.destination);
    };

    ws.onmessage = (msg) => {
      try {
        const data = JSON.parse(String(msg.data)) as {
          message_type?: string;
          text?: string;
        };
        const text = data.text?.trim();
        if (!text) return;
        if (data.message_type === 'committed_transcript') {
          onEvent({
            text,
            isFinal: true,
            confidence: 0.91,
            timestampSec: Math.floor(this.getElapsedSec()),
          });
        } else if (data.message_type === 'partial_transcript') {
          onEvent({
            text,
            isFinal: false,
            confidence: 0.85,
            timestampSec: Math.floor(this.getElapsedSec()),
          });
        }
      } catch {
        // Ignore control frames
      }
    };

    ws.onerror = () => onError('ElevenLabs Scribe v2 연결 실패 — 키 권한 또는 CORS 프록시를 확인해 주세요.');
  }

  updateContextTerms(): void {}

  stop(): void {
    this.processor?.disconnect();
    this.processor = null;
    if (this.audioCtx) {
      void this.audioCtx.close();
      this.audioCtx = null;
    }
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) {
      this.ws.close();
    }
    this.ws = null;
  }
}

/**
 * OpenAI `gpt-4o-transcribe` chunked transcription adapter (CER 4.9%, BYOK).
 * Uses 5-second rolling audio chunks with dynamic prompt glossary conditioning.
 */
class OpenAiTranscribeAdapter implements SttAdapter {
  readonly id: SttProviderId = 'openai';
  private recorder: MediaRecorder | null = null;
  private contextTerms: string[] = [];
  private active = false;

  constructor(
    private readonly settings: AppSettings,
    private readonly stream: MediaStream | null,
    private readonly getElapsedSec: () => number,
  ) {}

  async start({
    onEvent,
    onError,
    onStatus,
  }: {
    onEvent: (ev: SttEvent) => void;
    onError: (message: string) => void;
    onStatus: (status: string) => void;
  }): Promise<void> {
    if (!this.settings.openaiApiKey.trim()) {
      onError('OpenAI API 키를 입력해 주세요. (gpt-4o-transcribe · CER 4.9%)');
      return;
    }
    if (!this.stream) {
      onError('마이크 오디오 스트림이 필요합니다.');
      return;
    }

    this.active = true;
    const baseUrl = (this.settings.openaiBaseUrl.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
    onStatus('OpenAI gpt-4o-transcribe 연결됨');

    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : 'audio/webm';

    const recordChunk = () => {
      if (!this.active || !this.stream) return;
      const chunks: Blob[] = [];
      const rec = new MediaRecorder(this.stream, { mimeType });
      this.recorder = rec;
      const chunkStartSec = Math.floor(this.getElapsedSec());

      rec.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunks.push(ev.data);
      };
      rec.onstop = async () => {
        if (this.active) recordChunk();
        if (chunks.length === 0) return;
        const blob = new Blob(chunks, { type: mimeType });
        const form = new FormData();
        form.append('file', blob, 'chunk.webm');
        form.append('model', 'gpt-4o-transcribe');
        form.append('language', this.settings.language);
        if (this.contextTerms.length > 0) {
          form.append('prompt', this.contextTerms.join(', '));
        }
        try {
          const res = await fetch(`${baseUrl}/audio/transcriptions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${this.settings.openaiApiKey.trim()}` },
            body: form,
          });
          if (!res.ok) return;
          const json = (await res.json()) as { text?: string };
          const text = json.text?.trim();
          if (text) {
            onEvent({
              text,
              isFinal: true,
              confidence: 0.9,
              timestampSec: chunkStartSec,
            });
          }
        } catch {
          // Transient network hiccup; next chunk retries automatically
        }
      };

      rec.start();
      window.setTimeout(() => {
        if (rec.state !== 'inactive') rec.stop();
      }, 5000);
    };

    recordChunk();
  }

  updateContextTerms(terms: string[]): void {
    this.contextTerms = terms;
  }

  stop(): void {
    this.active = false;
    if (this.recorder && this.recorder.state !== 'inactive') {
      this.recorder.stop();
    }
    this.recorder = null;
  }
}

/**
 * Self-hosted local SOTA WebSocket adapter (`WhisperLiveKit` / local FastAPI
 * serving NVIDIA Nemotron-3-Diarization + Cohere Transcribe 2 / Qwen3-ASR 1.7B).
 */
class WhisperLiveKitAdapter implements SttAdapter {
  readonly id: SttProviderId = 'whisperlivekit';
  private ws: WebSocket | null = null;
  private recorder: MediaRecorder | null = null;
  private contextTerms: string[] = [];

  constructor(
    private readonly settings: AppSettings,
    private readonly stream: MediaStream | null,
    private readonly getElapsedSec: () => number,
  ) {}

  async start({
    onEvent,
    onError,
    onStatus,
  }: {
    onEvent: (ev: SttEvent) => void;
    onError: (message: string) => void;
    onStatus: (status: string) => void;
  }): Promise<void> {
    if (!this.stream) {
      onError('로컬 마이크 스트림이 필요합니다.');
      return;
    }

    const baseUrl = this.settings.whisperLiveKitUrl.trim() || 'ws://127.0.0.1:8000/asr';
    const url =
      this.contextTerms.length > 0
        ? `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}context=${encodeURIComponent(this.contextTerms.join(', '))}`
        : baseUrl;

    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      onStatus('로컬 SOTA STT(WhisperLiveKit/Nemotron-3) 연결됨');
      if (!this.stream) return;
      this.recorder = new MediaRecorder(this.stream, { mimeType: 'audio/webm' });
      this.recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0 && ws.readyState === WebSocket.OPEN) {
          ws.send(ev.data);
        }
      };
      this.recorder.start(300);
    };

    ws.onmessage = (msg) => {
      try {
        const data = JSON.parse(String(msg.data)) as {
          lines?: Array<{ text?: string; speaker?: number | string }>;
          buffer_transcription?: string;
        };
        const latest = data.lines?.[data.lines.length - 1];
        if (latest?.text?.trim()) {
          const parsedSpeaker =
            typeof latest.speaker === 'number'
              ? latest.speaker + 1
              : Number(String(latest.speaker || '').replace(/\D/g, '')) || undefined;
          onEvent({
            text: latest.text.trim(),
            isFinal: true,
            confidence: 0.9,
            speakerKey: parsedSpeaker,
            timestampSec: Math.floor(this.getElapsedSec()),
          });
        } else if (data.buffer_transcription?.trim()) {
          onEvent({
            text: data.buffer_transcription.trim(),
            isFinal: false,
            confidence: 0.8,
            timestampSec: Math.floor(this.getElapsedSec()),
          });
        }
      } catch {
        // Ignore control frames
      }
    };

    ws.onerror = () =>
      onError(`로컬 STT(${baseUrl}) 연결 실패 — 로컬 서버가 실행 중인지 확인해 주세요.`);
  }

  updateContextTerms(terms: string[]): void {
    this.contextTerms = terms;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'context', terms }));
      } catch {
        // Ignore unsupported control frames
      }
    }
  }

  stop(): void {
    if (this.recorder && this.recorder.state !== 'inactive') {
      this.recorder.stop();
    }
    this.recorder = null;
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) {
      this.ws.close();
    }
    this.ws = null;
  }
}

class WebSpeechAdapter implements SttAdapter {
  readonly id: SttProviderId = 'webspeech';
  private recognition: SpeechRecognitionLike | null = null;
  private stopped = false;

  constructor(
    private readonly language: 'ko' | 'en' | 'ja',
    private readonly getElapsedSec: () => number,
  ) {}

  async start({
    onEvent,
    onError,
    onStatus,
  }: {
    onEvent: (ev: SttEvent) => void;
    onError: (message: string) => void;
    onStatus: (status: string) => void;
  }): Promise<void> {
    const win = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionLike;
      webkitSpeechRecognition?: new () => SpeechRecognitionLike;
    };
    const Ctor = win.SpeechRecognition || win.webkitSpeechRecognition;
    if (!Ctor) {
      onError('이 브라우저는 Web Speech를 지원하지 않습니다. Soniox·ElevenLabs·로컬 STT를 선택해 주세요.');
      return;
    }

    const localeMap: Record<'ko' | 'en' | 'ja', string> = {
      ko: 'ko-KR',
      en: 'en-US',
      ja: 'ja-JP',
    };

    this.stopped = false;
    const rec = new Ctor();
    rec.lang = localeMap[this.language];
    rec.continuous = true;
    rec.interimResults = true;

    rec.onresult = (ev) => {
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const res = ev.results[i];
        const transcript = res[0]?.transcript?.trim();
        if (!transcript) continue;
        onEvent({
          text: transcript,
          isFinal: res.isFinal,
          confidence: res[0]?.confidence || 0.85,
          timestampSec: Math.floor(this.getElapsedSec()),
        });
      }
    };

    rec.onerror = (ev) => {
      if (ev.error !== 'no-speech' && ev.error !== 'aborted') {
        onError(`음성인식 오류: ${ev.error}`);
      }
    };

    rec.onend = () => {
      if (!this.stopped) {
        try {
          rec.start();
        } catch {
          // Ignore restart race
        }
      }
    };

    this.recognition = rec;
    rec.start();
    onStatus('브라우저 Web Speech 연결됨');
  }

  updateContextTerms(): void {}

  stop(): void {
    this.stopped = true;
    try {
      this.recognition?.stop();
    } catch {
      // Ignore already stopped
    }
    this.recognition = null;
  }
}
