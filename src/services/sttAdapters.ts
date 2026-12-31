import type {
  AppSettings,
  ConcreteSttProviderId,
  LanguageCode,
} from '../types/meeting';
import { fetchQuota, getStoredAccountId } from './account';
import type { ServerProxyCapabilities } from './sttRouter';

export interface SttEvent {
  text: string;
  isFinal: boolean;
  confidence: number;
  speakerKey?: number;
  timestampSec: number;
  providerId: ConcreteSttProviderId;
  latencyMs?: number;
}

export interface SttAdapter {
  readonly id: ConcreteSttProviderId;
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

/**
 * Pure real-time commercial + self-hosted SOTA STT adapters.
 * ZERO pre-transcribed demo data; every provider processes genuine live audio.
 */
export function createConcreteSttAdapter(
  providerId: ConcreteSttProviderId,
  settings: AppSettings,
  stream: MediaStream | null,
  getElapsedSec: () => number,
  proxy: ServerProxyCapabilities,
): SttAdapter {
  switch (providerId) {
    case 'assemblyai':
      return new AssemblyAi37RealtimeAdapter(settings, stream, getElapsedSec, proxy);
    case 'soniox':
      return new SonioxRealtimeAdapter(settings, stream, getElapsedSec);
    case 'elevenlabs':
      return new ElevenLabsScribeAdapter(settings, stream, getElapsedSec);
    case 'deepgram':
      return new DeepgramNova3Adapter(settings, stream, getElapsedSec);
    case 'openai':
      return new OpenAiTranscribeAdapter(settings, stream, getElapsedSec, proxy);
    case 'openrouter':
      return new OpenRouterAudioAdapter(settings, stream, getElapsedSec, proxy);
    case 'whisperlivekit':
      return new WhisperLiveKitAdapter(settings, stream, getElapsedSec);
    case 'webspeech':
      return new WebSpeechAdapter(settings.language, getElapsedSec);
  }
}

/**
 * AssemblyAI `assemblyai-stt-3-7-realtime` — Nov/Dec 2026 #1 Multi-Party Meeting
 * Streaming Diarization SOTA (6.30% NOTSOFAR DER, 32 languages incl. Korean,
 * native code-switching, word-level speaker attribution, and keyterms prompting).
 */
class AssemblyAi37RealtimeAdapter implements SttAdapter {
  readonly id: ConcreteSttProviderId = 'assemblyai';
  private ws: WebSocket | null = null;
  private audioCtx: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private contextTerms: string[] = [];
  private speakerMap = new Map<string, number>();
  private stopped = false;

  constructor(
    private readonly settings: AppSettings,
    private readonly stream: MediaStream | null,
    private readonly getElapsedSec: () => number,
    private readonly proxy: ServerProxyCapabilities,
  ) {}

  private mapSpeakerLabel(label?: string): number | undefined {
    if (!label || label === 'PENDING') return undefined;
    const existing = this.speakerMap.get(label);
    if (existing) return existing;
    const next = this.speakerMap.size + 1;
    this.speakerMap.set(label, next);
    return next;
  }

  /**
   * Silence/noise in Korean audio is hallucinated as short English ("Take it.",
   * "Thank you."). Hangul-mixed text and longer English sentences pass through.
   */
  private isForeignNoise(text: string): boolean {
    return this.settings.language === 'ko' && text.length <= 24 && !/[가-힣]/.test(text);
  }

  async start({
    onEvent,
    onError,
    onStatus,
  }: {
    onEvent: (ev: SttEvent) => void;
    onError: (message: string) => void;
    onStatus: (status: string) => void;
  }): Promise<void> {
    this.stopped = false;
    const key = this.settings.assemblyAiApiKey.trim();
    const accountId = key ? null : getStoredAccountId();
    if (!key && !(this.proxy.hasManagedStt && accountId)) {
      onError('AssemblyAI API 키를 넣거나(BYOK, 무료) 플랜 쿼타를 사용하세요.');
      return;
    }
    if (!this.stream) {
      onError('오디오 스트림이 없습니다.');
      return;
    }

    const params = new URLSearchParams({
      sample_rate: '16000',
      speech_model: 'assemblyai-stt-3-7-realtime-agent',
      speaker_labels: 'true',
      format_turns: 'true',
      min_turn_silence: '350',
      max_turn_silence: '700',
    });
    if (this.contextTerms.length > 0) {
      params.set('keyterms_prompt', JSON.stringify(this.contextTerms.slice(0, 100)));
    }

    let wsUrl: string;
    if (key) {
      // BYOK: user's own key mints a short-lived token; audio goes straight to AssemblyAI
      try {
        const res = await fetch('/api/stt/assemblyai-token', {
          method: 'POST',
          headers: { 'x-assemblyai-key': key },
        });
        const data = res.ok ? ((await res.json()) as { token?: string }) : {};
        if (!data.token) {
          onError('AssemblyAI 임시 토큰 발급 실패 — API 키를 확인해 주세요.');
          return;
        }
        params.set('token', data.token);
      } catch {
        onError('AssemblyAI 토큰 서버에 연결할 수 없습니다.');
        return;
      }
      wsUrl = `wss://streaming.assemblyai.com/v3/ws?${params.toString()}`;
    } else {
      // Managed: server relays with its key and meters socket time against the plan quota.
      // A WebSocket cannot report why it was refused, so check the balance first.
      const quota = await fetchQuota(accountId!);
      if (quota && quota.remainingSec <= 0) {
        onError('남은 쿼타가 없습니다. 충전하거나 내 키(BYOK)를 입력하세요.');
        return;
      }
      params.set('account', accountId!);
      const origin = window.location.origin.replace(/^http/, 'ws');
      wsUrl = `${origin}/api/stt/managed?${params.toString()}`;
    }

    // stop() may have run while the token or balance request was pending; a late socket would keep billing
    if (this.stopped) return;
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = async () => {
      onStatus(key ? 'AssemblyAI STT-3.7 연결됨 (내 키)' : 'AssemblyAI STT-3.7 연결됨 (플랜 쿼타)');
      if (!this.stream) return;
      const ctx = new AudioContext();
      this.audioCtx = ctx;
      if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
      const src = ctx.createMediaStreamSource(this.stream);
      const proc = ctx.createScriptProcessor(2048, 1, 1);
      const mute = ctx.createGain();
      mute.gain.value = 0;
      this.processor = proc;

      const ratio = ctx.sampleRate / 16000;
      proc.onaudioprocess = (ev) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const input = ev.inputBuffer.getChannelData(0);
        const outLen = Math.floor(input.length / ratio);
        const pcm = new Int16Array(outLen);
        for (let i = 0; i < outLen; i++) {
          const s0 = Math.floor(i * ratio);
          const s1 = Math.min(input.length, Math.floor((i + 1) * ratio));
          let acc = 0;
          for (let j = s0; j < s1; j++) acc += input[j];
          const v = Math.max(-1, Math.min(1, acc / Math.max(1, s1 - s0)));
          pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
        }
        ws.send(pcm.buffer);
      };
      src.connect(proc);
      proc.connect(mute);
      mute.connect(ctx.destination);
    };

    ws.onmessage = (msg) => {
      try {
        const data = JSON.parse(String(msg.data)) as {
          type?: string;
          transcript?: string;
          end_of_turn?: boolean;
          speaker_label?: string;
          speaker_confidence?: number;
          words?: Array<{ text?: string; word_is_final?: boolean; speaker?: string; confidence?: number }>;
        };
        if (data.type !== 'Turn' || !data.transcript?.trim()) return;

        if (!data.end_of_turn) {
          // Stream clean real-time words (strip UTF-8 partial artifacts & brief filler blips like "I" / "Uh," / ",")
          const rawPartial = data.transcript
            .replace(/\uFFFD/g, '')
            .replace(/\b\d{1,2}\s*[.?]?$/g, '')
            .trim();
          if (!rawPartial || /^[\s,.;:!?]+$/.test(rawPartial) || /^(?:I|Uh|Um|Ah)[.,!?]?$/i.test(rawPartial)) {
            return;
          }
          // Same rule as finals: a partial whose final gets rejected would linger in the live bar
          if (this.isForeignNoise(rawPartial)) return;
          onEvent({
            text: rawPartial,
            isFinal: false,
            confidence: 0.88,
            speakerKey: this.mapSpeakerLabel(data.speaker_label),
            timestampSec: Math.floor(this.getElapsedSec()),
            providerId: 'assemblyai',
          });
          return;
        }
        const words = (data.words ?? []).filter((w) => w.word_is_final && w.text);
        const runs: Array<{ sp?: string; texts: string[]; confSum: number; count: number }> = [];
        for (const w of words) {
          const sp = w.speaker && w.speaker !== 'PENDING' ? w.speaker : data.speaker_label;
          if (runs.length > 0 && runs[runs.length - 1].sp === sp) {
            runs[runs.length - 1].texts.push(w.text!);
            runs[runs.length - 1].confSum += w.confidence ?? 0.9;
            runs[runs.length - 1].count += 1;
          } else {
            runs.push({ sp, texts: [w.text!], confSum: w.confidence ?? 0.9, count: 1 });
          }
        }

        if (runs.length > 1) {
          for (const run of runs) {
            const text = run.texts.join(' ').trim();
            if (!text || this.isForeignNoise(text)) continue;
            onEvent({
              text,
              isFinal: true,
              confidence: run.confSum / Math.max(1, run.count),
              speakerKey: this.mapSpeakerLabel(run.sp),
              timestampSec: Math.floor(this.getElapsedSec()),
              providerId: 'assemblyai',
            });
          }
        } else {
          const text = data.transcript.trim();
          if (this.isForeignNoise(text)) return;
          onEvent({
            text,
            isFinal: true,
            confidence: data.speaker_confidence ?? 0.92,
            speakerKey: this.mapSpeakerLabel(data.speaker_label),
            timestampSec: Math.floor(this.getElapsedSec()),
            providerId: 'assemblyai',
          });
        }
      } catch {
        // Ignore Begin/Termination/keepalive frames
      }
    };

    ws.onerror = () => onError('AssemblyAI WebSocket 연결 실패');
    ws.onclose = (ev) => {
      if (ev.code === 4002) onError('플랜 쿼타를 모두 사용했습니다. 충전하거나 내 키(BYOK)로 계속하세요.');
    };
  }

  updateContextTerms(terms: string[]): void {
    this.contextTerms = terms;
  }

  stop(): void {
    this.stopped = true;
    this.processor?.disconnect();
    this.processor = null;
    if (this.audioCtx) {
      void this.audioCtx.close();
      this.audioCtx = null;
    }
    if (this.ws) {
      if (this.ws.readyState === WebSocket.OPEN) {
        try {
          this.ws.send(JSON.stringify({ type: 'Terminate' }));
        } catch {
          // Ignore closing race
        }
      }
      if (this.ws.readyState <= WebSocket.OPEN) this.ws.close();
      this.ws = null;
    }
  }
}
/**
 * Soniox `stt-rt-v6` — Multilingual real-time STT with native code-switching,
 * streaming speaker diarization, and live glossary context hints.
 */
class SonioxRealtimeAdapter implements SttAdapter {
  readonly id: ConcreteSttProviderId = 'soniox';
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
      onError('Soniox API 키가 필요합니다.');
      return;
    }
    if (!this.stream) {
      onError('오디오 스트림이 없습니다.');
      return;
    }

    const ws = new WebSocket('wss://stt-rt.soniox.com/transcribe-websocket');
    this.ws = ws;

    ws.onopen = () => {
      onStatus('Soniox stt-rt-v6 연결됨');
      const hints =
        this.settings.language === 'auto'
          ? ['ko', 'en', 'ja', 'zh']
          : [this.settings.language, 'en'];
      ws.send(
        JSON.stringify({
          api_key: this.settings.sonioxApiKey.trim(),
          model: 'stt-rt-v6',
          audio_format: 'pcm_s16le',
          sample_rate: 16000,
          num_channels: 1,
          language_hints: hints,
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
              providerId: 'soniox',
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
              providerId: 'soniox',
            });
          }
        }
      } catch {
        // Ignore keepalive frames
      }
    };

    ws.onerror = () => onError('Soniox WebSocket 연결 실패');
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
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) this.ws.close();
    this.ws = null;
  }
}

/**
 * Deepgram `nova-3` — Low-latency multilingual streaming STT with diarization
 * (preferred route for EN/ES/DE/FR meetings).
 */
class DeepgramNova3Adapter implements SttAdapter {
  readonly id: ConcreteSttProviderId = 'deepgram';
  private ws: WebSocket | null = null;
  private recorder: MediaRecorder | null = null;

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
    if (!this.settings.deepgramApiKey.trim()) {
      onError('Deepgram API 키가 필요합니다.');
      return;
    }
    if (!this.stream) {
      onError('오디오 스트림이 없습니다.');
      return;
    }

    const langParam = this.settings.language === 'auto' ? 'multi' : this.settings.language;
    const url = `wss://api.deepgram.com/v1/listen?model=nova-3&language=${encodeURIComponent(langParam)}&smart_format=true&diarize=true&interim_results=true`;
    const ws = new WebSocket(url, ['token', this.settings.deepgramApiKey.trim()]);
    this.ws = ws;

    ws.onopen = () => {
      onStatus('Deepgram Nova-3 연결됨');
      if (!this.stream) return;
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : 'audio/webm';
      this.recorder = new MediaRecorder(this.stream, { mimeType });
      this.recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0 && ws.readyState === WebSocket.OPEN) ws.send(ev.data);
      };
      this.recorder.start(250);
    };

    ws.onmessage = (msg) => {
      try {
        const data = JSON.parse(String(msg.data)) as {
          is_final?: boolean;
          channel?: {
            alternatives?: Array<{
              transcript?: string;
              confidence?: number;
              words?: Array<{ speaker?: number }>;
            }>;
          };
        };
        const alt = data.channel?.alternatives?.[0];
        const text = alt?.transcript?.trim();
        if (!text) return;
        const sp = alt?.words?.[0]?.speaker;
        onEvent({
          text,
          isFinal: Boolean(data.is_final),
          confidence: alt?.confidence ?? 0.88,
          speakerKey: typeof sp === 'number' ? sp + 1 : undefined,
          timestampSec: Math.floor(this.getElapsedSec()),
          providerId: 'deepgram',
        });
      } catch {
        // Ignore keepalive frames
      }
    };

    ws.onerror = () => onError('Deepgram Nova-3 WebSocket 연결 실패');
  }

  updateContextTerms(): void {}

  stop(): void {
    if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop();
    this.recorder = null;
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) this.ws.close();
    this.ws = null;
  }
}

/**
 * ElevenLabs `scribe_v2_realtime` multilingual WebSocket adapter.
 */
class ElevenLabsScribeAdapter implements SttAdapter {
  readonly id: ConcreteSttProviderId = 'elevenlabs';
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
      onError('ElevenLabs API 키가 필요합니다.');
      return;
    }
    if (!this.stream) {
      onError('오디오 스트림이 없습니다.');
      return;
    }

    const langQuery =
      this.settings.language === 'auto'
        ? ''
        : `&language_code=${encodeURIComponent(this.settings.language)}`;
    const url = `wss://api.elevenlabs.io/v1/speech-to-text/realtime?model_id=scribe_v2_realtime${langQuery}`;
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
            providerId: 'elevenlabs',
          });
        } else if (data.message_type === 'partial_transcript') {
          onEvent({
            text,
            isFinal: false,
            confidence: 0.85,
            timestampSec: Math.floor(this.getElapsedSec()),
            providerId: 'elevenlabs',
          });
        }
      } catch {
        // Ignore control frames
      }
    };

    ws.onerror = () => onError('ElevenLabs Scribe v2 연결 실패');
  }

  updateContextTerms(): void {}

  stop(): void {
    this.processor?.disconnect();
    this.processor = null;
    if (this.audioCtx) {
      void this.audioCtx.close();
      this.audioCtx = null;
    }
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) this.ws.close();
    this.ws = null;
  }
}

/**
 * OpenAI `gpt-4o-transcribe` live rolling-chunk adapter (multilingual + live
 * prompt glossary biasing). Supports direct BYOK key or local dev proxy `/api/stt/openai`.
 */
class OpenAiTranscribeAdapter implements SttAdapter {
  readonly id: ConcreteSttProviderId = 'openai';
  private recorder: MediaRecorder | null = null;
  private contextTerms: string[] = [];
  private active = false;

  constructor(
    private readonly settings: AppSettings,
    private readonly stream: MediaStream | null,
    private readonly getElapsedSec: () => number,
    private readonly proxy: ServerProxyCapabilities,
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
    const directKey = this.settings.openaiApiKey.trim();
    if (!directKey && !this.proxy.hasOpenAi) {
      onError('OpenAI API 키가 필요합니다.');
      return;
    }
    if (!this.stream) {
      onError('오디오 스트림이 없습니다.');
      return;
    }

    this.active = true;
    const endpoint = directKey
      ? 'https://api.openai.com/v1/audio/transcriptions'
      : '/api/stt/openai';
    onStatus('OpenAI gpt-4o-transcribe 실시간 연결됨');

    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : MediaRecorder.isTypeSupported('audio/mp4')
        ? 'audio/mp4'
        : 'audio/webm';
    const ext = mimeType.includes('mp4') ? 'm4a' : 'webm';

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
        const tReq = performance.now();
        const blob = new Blob(chunks, { type: mimeType });
        const form = new FormData();
        form.append('file', blob, `chunk.${ext}`);
        form.append('model', 'gpt-4o-transcribe');
        if (this.settings.language !== 'auto') {
          form.append('language', this.settings.language);
        }
        if (this.contextTerms.length > 0) {
          form.append('prompt', this.contextTerms.join(', '));
        }
        try {
          const res = await fetch(endpoint, {
            method: 'POST',
            headers: directKey ? { Authorization: `Bearer ${directKey}` } : undefined,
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
              providerId: 'openai',
              latencyMs: Math.round(performance.now() - tReq),
            });
          }
        } catch {
          // Retry automatically on next chunk
        }
      };

      rec.start();
      window.setTimeout(() => {
        if (rec.state !== 'inactive') rec.stop();
      }, 6000);
    };

    recordChunk();
  }

  updateContextTerms(terms: string[]): void {
    this.contextTerms = terms;
  }

  stop(): void {
    this.active = false;
    if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop();
    this.recorder = null;
  }
}

/**
 * Real-time commercial multilingual STT via OpenRouter multimodal audio
 * (`google/gemini-flash-latest` with `reasoning: { effort: "none" }`).
 * Encodes live 16kHz PCM16 chunks into standard WAV and streams them every 7s
 * with active glossary context — works identically across Chromium, WebKit, Safari.
 */
class OpenRouterAudioAdapter implements SttAdapter {
  readonly id: ConcreteSttProviderId = 'openrouter';
  private audioCtx: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private timerId: number | null = null;
  private pcmChunks: Int16Array[] = [];
  private chunkStartSec = 0;
  private contextTerms: string[] = [];
  private active = false;

  constructor(
    private readonly settings: AppSettings,
    private readonly stream: MediaStream | null,
    private readonly getElapsedSec: () => number,
    private readonly proxy: ServerProxyCapabilities,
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
    const directKey = this.settings.openrouterApiKey.trim();
    if (!directKey && !this.proxy.hasOpenRouter) {
      onError('OpenRouter API 키가 필요합니다.');
      return;
    }
    if (!this.stream) {
      onError('오디오 스트림이 없습니다.');
      return;
    }

    this.active = true;
    this.pcmChunks = [];
    this.chunkStartSec = Math.floor(this.getElapsedSec());

    const endpoint = directKey
      ? 'https://openrouter.ai/api/v1/chat/completions'
      : '/api/llm/chat';

    const ctx = new AudioContext();
    this.audioCtx = ctx;
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    const src = ctx.createMediaStreamSource(this.stream);
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    const mute = ctx.createGain();
    mute.gain.value = 0;
    this.processor = proc;

    const targetRate = 16000;
    const ratio = ctx.sampleRate / targetRate;

    proc.onaudioprocess = (ev) => {
      if (!this.active) return;
      const input = ev.inputBuffer.getChannelData(0);
      const outLen = Math.floor(input.length / ratio);
      const pcm = new Int16Array(outLen);
      for (let i = 0; i < outLen; i++) {
        const start = Math.floor(i * ratio);
        const end = Math.min(input.length, Math.floor((i + 1) * ratio));
        let acc = 0;
        for (let j = start; j < end; j++) acc += input[j];
        const s = Math.max(-1, Math.min(1, acc / Math.max(1, end - start)));
        pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      this.pcmChunks.push(pcm);
    };
    src.connect(proc);
    proc.connect(mute);
    mute.connect(ctx.destination);
    onStatus('OpenRouter Multimodal Audio 연결됨');

    const flush = async () => {
      if (!this.active || this.pcmChunks.length === 0) return;
      const batch = this.pcmChunks;
      const startSec = this.chunkStartSec;
      this.pcmChunks = [];
      this.chunkStartSec = Math.floor(this.getElapsedSec());

      const totalSamples = batch.reduce((n, arr) => n + arr.length, 0);
      if (totalSamples < 8000) return;

      let sumSq = 0;
      for (const arr of batch) {
        for (let i = 0; i < arr.length; i += 8) {
          const norm = arr[i] / 32768;
          sumSq += norm * norm;
        }
      }
      const rms = Math.sqrt(sumSq / Math.max(1, totalSamples / 8));
      if (rms < 0.005) return;

      const wavBase64 = encodePcm16ToWavBase64(batch, targetRate);
      const tReq = performance.now();
      const langHint =
        this.settings.language === 'auto'
          ? 'the exact spoken language(s), preserving code-switching'
          : this.settings.language;
      const glossHint =
        this.contextTerms.length > 0
          ? ` Domain glossary hints: ${this.contextTerms.join(', ')}.`
          : '';

      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(directKey
              ? { Authorization: `Bearer ${directKey}` }
              : getStoredAccountId()
                ? { Authorization: `Bearer ${getStoredAccountId()}` }
                : {}),
          },
          body: JSON.stringify({
            model: 'google/gemini-flash-latest',
            temperature: 0.0,
            reasoning: { effort: 'none' },
            messages: [
              {
                role: 'user',
                content: [
                  {
                    type: 'text',
                    text: `Transcribe this meeting audio verbatim in ${langHint}.${glossHint} If the clip is silent/unintelligible, return an empty string. Output ONLY the transcript text.`,
                  },
                  { type: 'input_audio', input_audio: { data: wavBase64, format: 'wav' } },
                ],
              },
            ],
          }),
        });
        if (!res.ok) return;
        const json = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const text = json.choices?.[0]?.message?.content?.trim();
        if (text && !/^\s*(\[silence\]|\[무음\]|none)\s*$/i.test(text)) {
          onEvent({
            text,
            isFinal: true,
            confidence: 0.9,
            timestampSec: startSec,
            providerId: 'openrouter',
            latencyMs: Math.round(performance.now() - tReq),
          });
        }
      } catch {
        // Transient error; next 7s chunk continues
      }
    };

    this.timerId = window.setInterval(() => {
      void flush();
    }, 7000);
  }

  updateContextTerms(terms: string[]): void {
    this.contextTerms = terms;
  }

  stop(): void {
    this.active = false;
    if (this.timerId !== null) {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
    this.processor?.disconnect();
    this.processor = null;
    if (this.audioCtx) {
      void this.audioCtx.close();
      this.audioCtx = null;
    }
    this.pcmChunks = [];
  }
}

function encodePcm16ToWavBase64(chunks: Int16Array[], sampleRate: number): string {
  const totalSamples = chunks.reduce((n, arr) => n + arr.length, 0);
  const dataBytes = totalSamples * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (const arr of chunks) {
    for (let i = 0; i < arr.length; i++) {
      view.setInt16(offset, arr[i], true);
      offset += 2;
    }
  }

  const bytes = new Uint8Array(buffer);
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

class WhisperLiveKitAdapter implements SttAdapter {
  readonly id: ConcreteSttProviderId = 'whisperlivekit';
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
      onError('로컬 오디오 스트림이 필요합니다.');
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
      onStatus('로컬 SOTA STT 연결됨');
      if (!this.stream) return;
      this.recorder = new MediaRecorder(this.stream, { mimeType: 'audio/webm' });
      this.recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0 && ws.readyState === WebSocket.OPEN) ws.send(ev.data);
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
            providerId: 'whisperlivekit',
          });
        } else if (data.buffer_transcription?.trim()) {
          onEvent({
            text: data.buffer_transcription.trim(),
            isFinal: false,
            confidence: 0.8,
            timestampSec: Math.floor(this.getElapsedSec()),
            providerId: 'whisperlivekit',
          });
        }
      } catch {
        // Ignore control frames
      }
    };

    ws.onerror = () => onError(`로컬 STT(${baseUrl}) 연결 실패`);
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
    if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop();
    this.recorder = null;
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) this.ws.close();
    this.ws = null;
  }
}

class WebSpeechAdapter implements SttAdapter {
  readonly id: ConcreteSttProviderId = 'webspeech';
  private recognition: SpeechRecognitionLike | null = null;
  private stopped = false;

  constructor(
    private readonly language: LanguageCode,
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
      onError('이 브라우저는 Web Speech를 지원하지 않습니다. 상용 SOTA API 키를 입력해 주세요.');
      return;
    }

    const localeMap: Record<LanguageCode, string> = {
      auto: 'ko-KR',
      ko: 'ko-KR',
      en: 'en-US',
      ja: 'ja-JP',
      zh: 'zh-CN',
      es: 'es-ES',
      de: 'de-DE',
      fr: 'fr-FR',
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
          providerId: 'webspeech',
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
          // Ignore transient restart race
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
