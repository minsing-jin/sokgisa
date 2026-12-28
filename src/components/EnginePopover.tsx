import { useEffect } from 'react';
import type { AppSettings, SttProviderId } from '../types/meeting';

interface EnginePopoverProps {
  open: boolean;
  settings: AppSettings;
  isRecording: boolean;
  onChange: (patch: Partial<AppSettings>) => void;
  onStart: () => void;
  onReset: () => void;
  onClose: () => void;
}

const PROVIDERS: Array<{ id: SttProviderId; label: string }> = [
  { id: 'demo', label: '데모 (Turbo)' },
  { id: 'soniox', label: 'Soniox v6' },
  { id: 'elevenlabs', label: 'Scribe v2' },
  { id: 'openai', label: 'GPT-4o' },
  { id: 'whisperlivekit', label: '로컬 SOTA' },
  { id: 'webspeech', label: 'Web Speech' },
];

export function EnginePopover({
  open,
  settings,
  isRecording,
  onChange,
  onStart,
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

  return (
    <div className="cfg-pop" role="dialog" aria-label="SOTA 음성인식 설정">
      <div className="cfg-row">
        <span>실시간 STT (2026 SOTA)</span>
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

      {settings.provider === 'soniox' && (
        <label className="cfg-row">
          <span>Soniox API Key (한국어 1위 · CER 4.2%)</span>
          <input
            type="password"
            className="cfg-in"
            placeholder="soniox_..."
            value={settings.sonioxApiKey}
            onChange={(e) => onChange({ sonioxApiKey: e.target.value })}
          />
        </label>
      )}

      {settings.provider === 'elevenlabs' && (
        <label className="cfg-row">
          <span>ElevenLabs API Key (Scribe v2 · CER 4.5%)</span>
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
          <span>로컬 SOTA WS (WhisperLiveKit / Nemotron-3 + Qwen3-ASR)</span>
          <input
            type="text"
            className="cfg-in mono"
            value={settings.whisperLiveKitUrl}
            onChange={(e) => onChange({ whisperLiveKitUrl: e.target.value })}
          />
        </label>
      )}

      {settings.provider !== 'demo' && (
        <label className="cfg-row" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <input
            type="checkbox"
            checked={settings.captureTabAudio}
            onChange={(e) => onChange({ captureTabAudio: e.target.checked })}
          />
          <span>탭·화상회의 오디오 함께 캡처 (봇 없음)</span>
        </label>
      )}

      <label className="cfg-row">
        <span>OpenAI / 호환 API Key (GPT-4o STT · 마무리 문체 정리)</span>
        <input
          type="password"
          className="cfg-in"
          placeholder="비워두면 오프라인 확정 기반 정리"
          value={settings.openaiApiKey}
          onChange={(e) => onChange({ openaiApiKey: e.target.value })}
        />
      </label>

      <div className="cfg-foot">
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
