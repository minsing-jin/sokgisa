import { useEffect, useRef, useState } from 'react';
import type {
  GlossaryEntry,
  SpeakerCluster,
  TranscriptUtterance,
} from '../types/meeting';
import { formatTime } from '../types/meeting';

interface TranscriptDrawerProps {
  open: boolean;
  utterances: TranscriptUtterance[];
  interimText: string;
  glossary: GlossaryEntry[];
  speakers: SpeakerCluster[];
  onPlayAt: (sec: number) => void;
  onApplyGlossary: (wrong: string, right: string) => number;
  onPopoverOpenChange: (open: boolean) => void;
}

interface PopoverState {
  term: string;
  value: string;
  x: number;
  y: number;
}

export function TranscriptDrawer({
  open,
  utterances,
  interimText,
  glossary,
  speakers,
  onPlayAt,
  onApplyGlossary,
  onPopoverOpenChange,
}: TranscriptDrawerProps) {
  const [hovered, setHovered] = useState(false);
  const [popover, setPopover] = useState<PopoverState | null>(null);
  // Queue incoming utterances while hovered or popover open (hover-freeze!)
  const [frozenList, setFrozenList] = useState<TranscriptUtterance[] | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const popInputRef = useRef<HTMLInputElement | null>(null);

  const isFrozen = hovered || popover !== null;
  const displayed = isFrozen && frozenList ? frozenList : utterances;
  const speakerMap = new Map(speakers.map((s) => [s.id, s.name]));

  useEffect(() => {
    onPopoverOpenChange(popover !== null);
  }, [popover, onPopoverOpenChange]);

  useEffect(() => {
    if (popover) {
      popInputRef.current?.focus();
      popInputRef.current?.select();
    }
  }, [popover]);

  // Flush queued lines on unfreeze & autoscroll only when near bottom
  useEffect(() => {
    if (!isFrozen) {
      setFrozenList(null);
      const el = bodyRef.current;
      if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 120) {
        el.scrollTop = el.scrollHeight;
      }
    }
  }, [isFrozen, utterances.length]);

  // Close popover on outside click or Escape
  useEffect(() => {
    if (!popover) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setPopover(null);
      }
    };
    const onClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && !target.closest('.pop') && !target.closest('.term') && !target.closest('.word-btn')) {
        setPopover(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('mousedown', onClick);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('mousedown', onClick);
    };
  }, [popover]);

  const openPopoverFor = (term: string, rect: DOMRect) => {
    if (!frozenList) setFrozenList(utterances);
    const x = Math.min(window.innerWidth - 264, Math.max(12, rect.left));
    const y = Math.min(window.innerHeight - 64, rect.bottom + 6);
    setPopover({ term, value: term, x, y });
  };

  const submitPopover = (e: React.FormEvent) => {
    e.preventDefault();
    if (!popover) return;
    const next = popover.value.trim();
    if (next && next !== popover.term) {
      onApplyGlossary(popover.term, next);
      // Immediately reflect fix in frozen snapshot too
      setFrozenList(null);
    }
    setPopover(null);
  };

  const renderLineText = (u: TranscriptUtterance) => {
    // Check if any known misheard phrase or flagged span exists
    const segments: React.ReactNode[] = [];
    let cursor = 0;

    for (const span of u.flaggedSpans) {
      if (span.start < cursor) continue;
      if (span.start > cursor) {
        segments.push(renderClickableWords(u.text.slice(cursor, span.start), `${u.id}-${cursor}`));
      }
      const isFixed = span.kind === 'glossary-fixed';
      segments.push(
        <button
          type="button"
          key={`${u.id}-sp-${span.start}`}
          className={`term${isFixed ? ' fixed' : ''}`}
          onClick={(ev) => openPopoverFor(span.term, ev.currentTarget.getBoundingClientRect())}
        >
          {span.term}
        </button>,
      );
      cursor = span.end;
    }

    if (cursor < u.text.length) {
      segments.push(renderClickableWords(u.text.slice(cursor), `${u.id}-tail`));
    }
    return segments;
  };

  const renderClickableWords = (chunk: string, keyPrefix: string) => {
    // Allow clicking any 2+ char word or phrase to fix misheard proper nouns
    return chunk.split(/(\s+)/).map((tok, i) => {
      if (/^\s+$/.test(tok) || tok.length < 2) {
        return <span key={`${keyPrefix}-${i}`}>{tok}</span>;
      }
      return (
        <button
          type="button"
          key={`${keyPrefix}-${i}`}
          className="word-btn"
          onClick={(ev) => openPopoverFor(tok.replace(/[.,!?]+$/, ''), ev.currentTarget.getBoundingClientRect())}
        >
          {tok}
        </button>
      );
    });
  };

  return (
    <>
      <aside
        className={`drawer${open ? ' open' : ''}${isFrozen ? ' frozen' : ''}`}
        aria-label="자막"
        onMouseEnter={() => {
          setHovered(true);
          setFrozenList(utterances);
        }}
        onMouseLeave={() => setHovered(false)}
      >
        <div className="d-head">
          <span>자막</span>
          <i className="live-dot" />
        </div>

        <div className="d-body" ref={bodyRef}>
          {displayed.map((u) => (
            <div className="tl new" key={u.id}>
              <div className="tm">
                <button
                  type="button"
                  className="ts"
                  onClick={() => onPlayAt(u.timestampSec)}
                >
                  {formatTime(u.timestampSec)}
                </button>
                <span>{speakerMap.get(u.speakerId) ?? '화자'}</span>
              </div>
              <p>{renderLineText(u)}</p>
            </div>
          ))}
          {!isFrozen && interimText && (
            <div className="tl interim">
              <p>{interimText}</p>
            </div>
          )}
        </div>

        <div className="d-foot">
          {glossary.slice(-4).map((g) => (
            <span key={g.id}>
              {g.wrong}
              <span className="arrow">→</span>
              <b>{g.right}</b>
            </span>
          ))}
        </div>
      </aside>

      {popover && (
        <form
          className="pop"
          style={{ left: popover.x, top: popover.y }}
          onSubmit={submitPopover}
        >
          <input
            ref={popInputRef}
            value={popover.value}
            onChange={(e) => setPopover({ ...popover, value: e.target.value })}
            spellCheck={false}
            autoComplete="off"
            aria-label="교정"
          />
          <kbd>↵</kbd>
        </form>
      )}
    </>
  );
}
