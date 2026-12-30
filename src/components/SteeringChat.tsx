import { useEffect, useRef, useState } from 'react';
import type { SteeringMessage } from '../types/meeting';
import { formatTime } from '../types/meeting';

interface SteeringChatProps {
  open: boolean;
  messages: SteeringMessage[];
  isBusy: boolean;
  pendingCount?: number;
  canUndo: boolean;
  onSend: (instruction: string) => void;
  onUndo: () => void;
}

export function SteeringChat({
  open,
  messages,
  isBusy,
  pendingCount = 0,
  canUndo,
  onSend,
  onUndo,
}: SteeringChatProps) {
  const [text, setText] = useState('');
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, isBusy, pendingCount]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = text.trim();
    if (!clean) return;
    setText('');
    onSend(clean);
    inputRef.current?.focus();
  };
  return (
    <aside
      className={`steer-pane${open ? ' open' : ''}`}
      aria-label="실시간 Steering 채팅"
    >
      <div className="steer-head">
        <span>Steering</span>
        {canUndo && (
          <button type="button" className="txt" onClick={onUndo}>
            되돌리기 <kbd>⌘Z</kbd>
          </button>
        )}
      </div>

      <div className="steer-list" ref={listRef}>
        {messages.length === 0 && (
          <div className="steer-hint">
            <p>AI가 실시간으로 회의록을 정리하고 오타를 검수합니다.</p>
            <p>틀리거나 놓친 부분만 편하게 지시해 주세요.</p>
            <ul>
              <li>"높은 분을 마주쳤어요야" (오타 원문 생략 가능)</li>
              <li>"멀리서 김팀장이 예산 2억 보류 반대했어"</li>
              <li>"이건 확정 아니고 보류로 바꿔줘"</li>
              <li>"지금 논의한 구조 mermaid로 정리해줘"</li>
            </ul>
          </div>
        )}

        {messages.map((m) => (
          <div key={m.id} className={`steer-msg ${m.role}`}>
            <span className="steer-ts mono">{formatTime(m.timestampSec)}</span>
            <div className="steer-bubble">{m.text}</div>
          </div>
        ))}

        {isBusy && (
          <div className="steer-msg agent">
            <span className="steer-ts mono">…</span>
            <div className="steer-bubble busy">
              {pendingCount > 0 ? `반영 중 · 대기 ${pendingCount}건` : '반영 중'}
            </div>
          </div>
        )}
      </div>

      <div className="steer-chips" aria-label="빠른 조향">
        {[
          { label: '구조도 그려줘', text: '지금까지 논의된 핵심 흐름을 Mermaid 구조도로 그려줘' },
          { label: '핵심 압축', text: '중복된 말은 합치고 핵심 요점만 간결하게 정리해줘' },
          { label: '방금 건 보류', text: '방금 안건은 확정 말고 보류로 표시해줘' },
        ].map((chip) => (
          <button
            key={chip.label}
            type="button"
            className="steer-chip"
            onClick={() => onSend(chip.text)}
          >
            {chip.label}
          </button>
        ))}
      </div>

      <form className="steer-form" onSubmit={submit}>
        <input
          ref={inputRef}
          className="steer-inp"
          value={text}
          placeholder="예: 높은 분을 마주쳤어요야 / 못 들은 발언 추가…"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) {
              e.stopPropagation();
            }
          }}
        />
        <button type="submit" className="steer-send" disabled={!text.trim()}>
          ↵
        </button>
      </form>
    </aside>
  );
}
