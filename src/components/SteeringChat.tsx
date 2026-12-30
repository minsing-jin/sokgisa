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
  pinnedItem?: { id: string; timestampSec: number; summary: string } | null;
  onClearPin?: () => void;
  autoDiagram?: boolean;
  onToggleAutoDiagram?: () => void;
}

const QUICK_CHIPS = [
  { label: '구조도 그려줘', text: '지금까지 논의된 핵심 흐름을 Mermaid 구조도로 그려줘' },
  { label: '핵심 압축', text: '중복된 말은 합치고 핵심 요점만 간결하게 정리해줘' },
  { label: '방금 건 보류', text: '방금 안건은 확정 말고 보류로 표시해줘' },
];

/** Agent confirmations arrive prefixed with "✓"; lift it out into a tinted check badge. */
function MessageBubble({ message }: { message: SteeringMessage }) {
  const confirmed = message.role === 'agent' ? message.text.match(/^✓\s*([\s\S]*)$/) : null;
  if (!confirmed) return <div className="steer-bubble">{message.text}</div>;
  return (
    <div className="steer-bubble confirmed">
      <span className="steer-check">✓</span>
      <span>{confirmed[1]}</span>
    </div>
  );
}

export function SteeringChat({
  open,
  messages,
  isBusy,
  pendingCount = 0,
  canUndo,
  onSend,
  onUndo,
  pinnedItem = null,
  onClearPin,
  autoDiagram = false,
  onToggleAutoDiagram,
}: SteeringChatProps) {
  const [text, setText] = useState('');
  const listRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, isBusy, pendingCount]);

  // A hidden pane cannot take focus, so also run when it opens with an item already pinned
  const pinnedId = pinnedItem?.id;
  useEffect(() => {
    if (open && pinnedId) inputRef.current?.focus({ preventScroll: true });
  }, [open, pinnedId]);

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
        <span className="steer-title">Steering</span>
        <span className={`steer-status${isBusy ? ' busy' : ''}`} role="status">
          {isBusy ? '반영 중' : '준비됨'}
        </span>
        {onToggleAutoDiagram && (
          <button
            type="button"
            className="auto-pill"
            aria-pressed={autoDiagram}
            onClick={onToggleAutoDiagram}
            title="회의가 진행되는 동안 구조도를 계속 갱신"
          >
            자동 구조도
          </button>
        )}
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
              <li>"화자 1은 국회의원, 화자 2는 하니야" (화자 이름 지정)</li>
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
            <MessageBubble message={m} />
          </div>
        ))}

        {isBusy && (
          <div className="steer-msg agent">
            <div className="steer-bubble busy">
              <span className="steer-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              {pendingCount > 0 ? `반영 중 · 대기 ${pendingCount}건` : '반영 중'}
            </div>
          </div>
        )}
      </div>

      <div className="steer-dock">
        <div className="steer-chips" role="group" aria-label="빠른 조향">
          {QUICK_CHIPS.map((chip) => (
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

        {pinnedItem && (
          <div className="steer-target">
            <span className="steer-target-text" title={pinnedItem.summary}>
              <b>대상</b> · <span className="mono">{formatTime(pinnedItem.timestampSec)}</span>{' '}
              {pinnedItem.summary}
            </span>
            {onClearPin && (
              <button
                type="button"
                className="steer-target-clear"
                aria-label="조향 대상 해제"
                onClick={() => {
                  onClearPin();
                  inputRef.current?.focus();
                }}
              >
                ×
              </button>
            )}
          </div>
        )}

        <form className="steer-form" onSubmit={submit}>
          <input
            ref={inputRef}
            className="steer-inp"
            value={text}
            placeholder="예: 높은 분을 마주쳤어요야 / 못 들은 발언 추가…"
            aria-label="Steering 지시"
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) {
                e.stopPropagation();
              }
            }}
          />
          <button
            type="submit"
            className="steer-send"
            disabled={!text.trim()}
            aria-label="보내기"
          >
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
              <path
                d="M8 13V3.5M3.75 7.5 8 3.25l4.25 4.25"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </form>
      </div>
    </aside>
  );
}
