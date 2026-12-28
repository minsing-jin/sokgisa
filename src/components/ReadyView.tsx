import { useEffect, useMemo, useRef, useState } from 'react';
import { parsePreFlightPaste } from '../engine/composerParser';
import type { PreFlightConfig } from '../types/meeting';

interface ReadyViewProps {
  active: boolean;
  onStart: (seed?: PreFlightConfig) => void;
  onOpenSettings: () => void;
}

export function ReadyView({ active, onStart, onOpenSettings }: ReadyViewProps) {
  const [raw, setRaw] = useState('');
  const areaRef = useRef<HTMLTextAreaElement | null>(null);

  const parsed = useMemo(() => parsePreFlightPaste(raw), [raw]);
  const hasSeed =
    parsed.attendees.length > 0 ||
    parsed.agendas.length > 0 ||
    parsed.glossary.length > 0;

  useEffect(() => {
    if (!active) return;
    const onPaste = () => {
      if (document.activeElement !== areaRef.current) {
        areaRef.current?.focus();
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [active]);

  const handleStart = () => {
    if (!hasSeed) {
      onStart();
      return;
    }
    onStart({
      title: parsed.agendas[0] || '',
      attendeesRaw: parsed.attendees.join(', '),
      agendasRaw: parsed.agendas.join('\n'),
      glossaryRaw: parsed.glossary.map((g) => `${g.wrong}=${g.right}`).join('\n'),
    });
  };

  return (
    <section className={`view${active ? ' on' : ''}`} aria-label="준비" aria-hidden={!active}>
      <header className="bar">
        <button type="button" className="rec off" onClick={onOpenSettings}>
          <i className="dot" />
          <span className="mono">설정</span>
        </button>
        <span />
      </header>

      <div className="ready-col">
        <label className="ready-label" htmlFor="preflight-paste">
          붙여넣기
        </label>
        <textarea
          ref={areaRef}
          id="preflight-paste"
          className="ready-area"
          rows={3}
          placeholder="초대장 · 참석자 · 안건"
          value={raw}
          onChange={(e) => setRaw(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              handleStart();
            }
          }}
        />

        {hasSeed && (
          <div className="ready-chips">
            {parsed.attendees.length > 0 && (
              <span className="seed-chip">참석 {parsed.attendees.length}</span>
            )}
            {parsed.agendas.length > 0 && (
              <span className="seed-chip">안건 {parsed.agendas.length}</span>
            )}
            {parsed.glossary.length > 0 && (
              <span className="seed-chip">용어 {parsed.glossary.length}</span>
            )}
          </div>
        )}

        <div className="ready-actions">
          <span />
          <button type="button" className="primary" onClick={handleStart}>
            시작
          </button>
        </div>
      </div>
    </section>
  );
}
