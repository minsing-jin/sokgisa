import { useEffect } from 'react';
import {
  providerLabel,
  type RouteDecision,
  type ServerProxyCapabilities,
} from '../services/sttRouter';
import type {
  AbProviderStats,
  AppSettings,
  ConcreteSttProviderId,
  LanguageCode,
  SttProviderId,
} from '../types/meeting';

interface EnginePopoverProps {
  open: boolean;
  settings: AppSettings;
  proxyCaps: ServerProxyCapabilities;
  routeDecision: RouteDecision;
  abStats: Record<string, AbProviderStats>;
  isRecording: boolean;
  onChange: (patch: Partial<AppSettings>) => void;
  onStart: () => void;
  onStartFile: (file: File) => void;
  onReset: () => void;
  onClose: () => void;
}

const PROVIDERS: Array<{ id: SttProviderId; label: string }> = [
  { id: 'auto', label: '자동 라우팅' },
  { id: 'assemblyai', label: 'AssemblyAI 3.7 ★' },
  { id: 'elevenlabs', label: 'Scribe v3' },
  { id: 'soniox', label: 'Soniox v6' },
  { id: 'deepgram', label: 'Nova-3' },
  { id: 'openrouter', label: 'OpenRouter Audio' },
  { id: 'openai', label: 'GPT-4o' },
  { id: 'whisperlivekit', label: '로컬 WS' },
  { id: 'webspeech', label: 'Web Speech' },
];

const LANGUAGES: Array<{ id: LanguageCode; label: string }> = [
  { id: 'auto', label: '다국어 자동' },
  { id: 'ko', label: '한국어' },
  { id: 'en', label: 'English' },
  { id: 'ja', label: '日本語' },
  { id: 'zh', label: '中文' },
  { id: 'es', label: 'ES' },
  { id: 'de', label: 'DE' },
  { id: 'fr', label: 'FR' },
];

const SHADOW_OPTIONS: Array<{ id: ConcreteSttProviderId | 'none'; label: string }> = [
  { id: 'none', label: '끄기' },
  { id: 'assemblyai', label: 'AssemblyAI 3.7' },
  { id: 'elevenlabs', label: 'Scribe v3' },
  { id: 'soniox', label: 'Soniox v6' },
  { id: 'deepgram', label: 'Nova-3' },
];

export function EnginePopover({
  open,
  settings,
  proxyCaps,
  routeDecision,
  abStats,
  isRecording,
  onChange,
  onStart,
  onStartFile,
  onReset,
  onClose,
}: EnginePopoverProps) {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && !target.closest('.cfg-pop') && !target.closest('.rec')) {
        onClose();
      }
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [open, onClose]);

  if (!open) return null;

  const abEntries = Object.values(abStats);

  return (
    <div className="cfg-pop" role="dialog" aria-label="다국어 SOTA 라우터 설정">
      <div className="cfg-row">
        <span>언어 · 코드스위칭</span>
        <div className="cfg-chips">
          {LANGUAGES.map((l) => (
            <button
              type="button"
              key={l.id}
              className="cfg-chip"
              aria-pressed={settings.language === l.id}
              onClick={() => onChange({ language: l.id })}
            >
              {l.label}
            </button>
          ))}
        </div>
      </div>

      <div className="cfg-row">
        <span>STT 라우터 ({routeDecision.reason})</span>
        <div className="cfg-chips">
          {PROVIDERS.map((p) => (
            <button
              type="button"
              key={p.id}
              className="cfg-chip"
              aria-pressed={settings.provider === p.id}
              onClick={() => onChange({ provider: p.id })}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      <div className="cfg-row">
        <span>A/B Shadow 비교 (동시 스트리밍 측정)</span>
        <div className="cfg-chips">
          {SHADOW_OPTIONS.map((p) => (
            <button
              type="button"
              key={p.id}
              className="cfg-chip"
              aria-pressed={settings.shadowProvider === p.id}
              onClick={() => onChange({ shadowProvider: p.id })}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      {abEntries.length > 0 && (
        <div className="cfg-row">
          <span>실시간 A/B 결과</span>
          {abEntries.map((st) => (
            <div key={st.providerId} className="mono" style={{ fontSize: 11, color: 'var(--ink)' }}>
              {providerLabel(st.providerId)} · {st.utterances}건 · conf {st.avgConfidence}
              {st.avgLatencyMs ? ` · ${st.avgLatencyMs}ms` : ''}
            </div>
          ))}
        </div>
      )}

      {(settings.provider === 'auto' || settings.provider === 'assemblyai' || settings.shadowProvider === 'assemblyai') && (
        <label className="cfg-row">
          <span>AssemblyAI Key (다화자 회의 1위 · DER 6.3% · 무료 $50{proxyCaps.hasAssemblyAi ? ' · 서버 연결됨' : ''})</span>
          <input
            type="password"
            className="cfg-in"
            placeholder={proxyCaps.hasAssemblyAi ? '서버 환경변수 사용 중' : 'assemblyai key...'}
            value={settings.assemblyAiApiKey}
            onChange={(e) => onChange({ assemblyAiApiKey: e.target.value })}
          />
        </label>
      )}

      {(settings.provider === 'auto' || settings.provider === 'soniox' || settings.shadowProvider === 'soniox') && (
        <label className="cfg-row">
          <span>Soniox API Key (한국어 가성비 · CER 4.2%)</span>
          <input
            type="password"
            className="cfg-in"
            placeholder="soniox_..."
            value={settings.sonioxApiKey}
            onChange={(e) => onChange({ sonioxApiKey: e.target.value })}
          />
        </label>
      )}

      {(settings.provider === 'auto' || settings.provider === 'deepgram' || settings.shadowProvider === 'deepgram') && (
        <label className="cfg-row">
          <span>Deepgram Nova-3 Key (EN·EU 저지연 1위)</span>
          <input
            type="password"
            className="cfg-in"
            placeholder="dg_..."
            value={settings.deepgramApiKey}
            onChange={(e) => onChange({ deepgramApiKey: e.target.value })}
          />
        </label>
      )}

      {(settings.provider === 'elevenlabs' || settings.shadowProvider === 'elevenlabs') && (
        <label className="cfg-row">
          <span>ElevenLabs Scribe v2 Key</span>
          <input
            type="password"
            className="cfg-in"
            placeholder="xi_..."
            value={settings.elevenLabsApiKey}
            onChange={(e) => onChange({ elevenLabsApiKey: e.target.value })}
          />
        </label>
      )}

      {settings.provider === 'whisperlivekit' && (
        <label className="cfg-row">
          <span>로컬 STT WebSocket</span>
          <input
            type="text"
            className="cfg-in mono"
            value={settings.whisperLiveKitUrl}
            onChange={(e) => onChange({ whisperLiveKitUrl: e.target.value })}
          />
        </label>
      )}

      <label className="cfg-row">
        <span>OpenRouter Key (실시간 LLM 정제 · 이상치 감지{proxyCaps.hasOpenRouter ? ' · 서버 연결됨' : ''})</span>
        <input
          type="password"
          className="cfg-in"
          placeholder={proxyCaps.hasOpenRouter ? '서버 환경변수 사용 중 (비워두면 자동)' : 'sk-or-...'}
          value={settings.openrouterApiKey}
          onChange={(e) => onChange({ openrouterApiKey: e.target.value })}
        />
      </label>

      <label className="cfg-row">
        <span>OpenAI Key (gpt-4o-transcribe{proxyCaps.hasOpenAi ? ' · 서버 연결됨' : ''})</span>
        <input
          type="password"
          className="cfg-in"
          placeholder={proxyCaps.hasOpenAi ? '서버 환경변수 사용 중 (비워두면 자동)' : 'sk-...'}
          value={settings.openaiApiKey}
          onChange={(e) => onChange({ openaiApiKey: e.target.value })}
        />
      </label>

      <label className="cfg-row" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <input
          type="checkbox"
          checked={settings.captureTabAudio}
          onChange={(e) => onChange({ captureTabAudio: e.target.checked })}
        />
        <span>탭·화상회의 오디오 함께 녹음 (봇 없음)</span>
      </label>

      <div className="cfg-foot">
        <label className="txt" style={{ cursor: 'pointer', marginRight: 'auto', position: 'relative' }}>
          오디오 파일 테스트
          <input
            type="file"
            accept="audio/*,video/*"
            style={{ position: 'absolute', inset: 0, opacity: 0, width: '100%', height: '100%', cursor: 'pointer' }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) {
                onClose();
                onStartFile(file);
              }
            }}
          />
        </label>
        <button
          type="button"
          className="txt"
          onClick={() => {
            onReset();
            onClose();
          }}
        >
          초기화
        </button>
        {!isRecording && (
          <button
            type="button"
            className="end"
            onClick={() => {
              onClose();
              onStart();
            }}
          >
            시작
          </button>
        )}
      </div>
    </div>
  );
}
