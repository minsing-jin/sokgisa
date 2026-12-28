import { useEffect, useMemo, useRef, useState } from 'react';
import { parseComposerInput, type ParsedCommand } from '../engine/composerParser';
import type {
  FocusQuestion,
  LedgerItem,
  MinutesBlock,
  SpeakerCluster,
} from '../types/meeting';
import { formatTime } from '../types/meeting';
import { ProvenanceGlyph } from './ProvenanceGlyph';

interface LivingSpineProps {
  blocks: MinutesBlock[];
  ledger: LedgerItem[];
  speakers: SpeakerCluster[];
  activeSpeakerId: string;
  interimText: string;
  elapsedSec: number;
  isRecording: boolean;
  composerOpen: boolean;
  composerText: string;
  pendingDestructive: Extract<ParsedCommand, { destructive: true }> | null;
  highlightedBlockId: string | null;
  focusQuestion: FocusQuestion | null;
  errorMessage: string | null;
  onComposerChange: (v: string) => void;
  onComposerSubmit: () => void;
  onComposerClose: () => void;
  onConfirmDestructive: () => void;
  onCancelDestructive: () => void;
  onPlayAt: (sec: number) => void;
  onAcceptRevision: (blockId: string) => void;
  onEditBlock: (blockId: string, text: string) => void;
  onApplyGlossary: (wrong: string, right: string) => number;
  onReassignSpeaker: (blockId: string, speakerId: string, propagate?: boolean) => void;
  onSplitTurnAtTerm: (blockId: string, term: string) => void;
  onResolveQuestion: (optionIndex: number) => void;
  onInlinePopoverChange: (open: boolean) => void;
}

interface WordPopoverState {
  blockId: string;
  term: string;
  value: string;
  x: number;
  y: number;
}

interface SpeakerPickerState {
  blockId: string;
  currentSpeakerId: string;
  x: number;
  y: number;
}

export function LivingSpine({
  blocks,
  ledger,
  speakers,
  activeSpeakerId,
  interimText,
  elapsedSec,
  isRecording,
  composerOpen,
  composerText,
  pendingDestructive,
  highlightedBlockId,
  focusQuestion,
  errorMessage,
  onComposerChange,
  onComposerSubmit,
  onComposerClose,
  onConfirmDestructive,
  onCancelDestructive,
  onPlayAt,
  onAcceptRevision,
  onEditBlock,
  onApplyGlossary,
  onReassignSpeaker,
  onSplitTurnAtTerm,
  onResolveQuestion,
  onInlinePopoverChange,
}: LivingSpineProps) {
  const composerRef = useRef<HTMLInputElement | null>(null);
  const popInputRef = useRef<HTMLInputElement | null>(null);
  const tailEndRef = useRef<HTMLDivElement | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [peekRevId, setPeekRevId] = useState<string | null>(null);
  const [wordPop, setWordPop] = useState<WordPopoverState | null>(null);
  const [speakerPop, setSpeakerPop] = useState<SpeakerPickerState | null>(null);

  const speakerMap = new Map(speakers.map((s) => [s.id, s]));
  const ledgerByBlock = new Map<string, LedgerItem>();
  for (const item of ledger) {
    if (item.blockId) ledgerByBlock.set(item.blockId, item);
  }

  const parsedEcho = useMemo(() => parseComposerInput(composerText)?.echo ?? '', [composerText]);

  useEffect(() => {
    onInlinePopoverChange(wordPop !== null || speakerPop !== null || editingId !== null);
  }, [wordPop, speakerPop, editingId, onInlinePopoverChange]);

  useEffect(() => {
    if (composerOpen) composerRef.current?.focus();
  }, [composerOpen]);

  useEffect(() => {
    if (wordPop) {
      popInputRef.current?.focus();
      popInputRef.current?.select();
    }
  }, [wordPop]);

  // Smooth typewriter follow when user has not detached scroll or opened a popover
  useEffect(() => {
    if (wordPop || speakerPop || editingId) return;
    tailEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [blocks.length, composerOpen, wordPop, speakerPop, editingId]);

  // Close inline popovers on outside click or Escape
  useEffect(() => {
    if (!wordPop && !speakerPop) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setWordPop(null);
        setSpeakerPop(null);
      }
    };
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t) return;
      if (wordPop && !t.closest('.pop') && !t.closest('.spine-word') && !t.closest('.term')) {
        setWordPop(null);
      }
      if (speakerPop && !t.closest('.spk-pop') && !t.closest('.spk-runin')) {
        setSpeakerPop(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('mousedown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('mousedown', onDown);
    };
  }, [wordPop, speakerPop]);

  const openWordFix = (blockId: string, rawToken: string, rect: DOMRect) => {
    const clean = rawToken.replace(/^[.,!?'"]+|[.,!?'"]+$/g, '').trim();
    if (!clean) return;
    setSpeakerPop(null);
    setWordPop({
      blockId,
      term: clean,
      value: clean,
      x: Math.min(window.innerWidth - 280, Math.max(12, rect.left)),
      y: Math.min(window.innerHeight - 64, rect.bottom + 6),
    });
  };

  const openSpeakerPicker = (block: MinutesBlock, rect: DOMRect) => {
    setWordPop(null);
    setSpeakerPop({
      blockId: block.id,
      currentSpeakerId: block.speakerId,
      x: Math.min(window.innerWidth - 220, Math.max(12, rect.left)),
      y: Math.min(window.innerHeight - 120, rect.bottom + 6),
    });
  };

  const submitWordFix = (e: React.FormEvent) => {
    e.preventDefault();
    if (!wordPop) return;
    const next = wordPop.value.trim();
    if (next && next !== wordPop.term) {
      onApplyGlossary(wordPop.term, next);
    }
    setWordPop(null);
  };

  const renderClickableChunk = (blockId: string, chunk: string, keyPrefix: string) =>
    chunk.split(/(\s+)/).map((tok, idx) => {
      if (/^\s+$/.test(tok) || tok.replace(/[.,!?'"]/g, '').length < 2) {
        return <span key={`${keyPrefix}-${idx}`}>{tok}</span>;
      }
      return (
        <button
          type="button"
          key={`${keyPrefix}-${idx}`}
          className="spine-word"
          onClick={(ev) => openWordFix(blockId, tok, ev.currentTarget.getBoundingClientRect())}
        >
          {tok}
        </button>
      );
    });

  const renderBlockText = (block: MinutesBlock) => {
    // Human-locked `●` facts stay immutable on single click; double-click still edits
    if (block.provenance === 'human') {
      return (
        <span
          onDoubleClick={() => {
            setEditingId(block.id);
            setEditDraft(block.text);
          }}
        >
          {block.text}
        </span>
      );
    }

    const parts: React.ReactNode[] = [];
    let cursor = 0;
    for (const span of block.flaggedSpans) {
      if (span.start < cursor) continue;
      if (span.start > cursor) {
        parts.push(renderClickableChunk(block.id, block.text.slice(cursor, span.start), `${block.id}-${cursor}`));
      }
      const isFixed = span.kind === 'glossary-fixed';
      const isLow = span.kind === 'low-confidence';
      parts.push(
        <button
          type="button"
          key={`${block.id}-sp-${span.start}`}
          className={isFixed ? 'term fixed' : isLow ? 'term' : 'spine-word'}
          onClick={(ev) => openWordFix(block.id, span.term, ev.currentTarget.getBoundingClientRect())}
        >
          {span.term}
        </button>,
      );
      cursor = span.end;
    }
    if (cursor < block.text.length) {
      parts.push(renderClickableChunk(block.id, block.text.slice(cursor), `${block.id}-tail`));
    }
    return parts;
  };

  const visibleBlocks = blocks.filter((b) => !b.pruned);
  const activeSpeaker = speakerMap.get(activeSpeakerId);

  let prevAgenda = '';
  let prevSpeaker = '';

  return (
    <>
      <main className="sheet live-spine">
        {visibleBlocks.map((block) => {
          const showTopic = block.agendaTitle && block.agendaTitle !== prevAgenda;
          prevAgenda = block.agendaTitle;

          const sp = speakerMap.get(block.speakerId);
          const showSpeaker = showTopic || block.speakerId !== prevSpeaker;
          prevSpeaker = block.speakerId;

          const ledgerItem = ledgerByBlock.get(block.id);
          const ledgerLabel = ledgerItem
            ? ledgerItem.kind === 'decision'
              ? '결정'
              : `할 일${sp?.isNamed ? ` · ${sp.name}` : ''}`
            : '';

          const isEditing = editingId === block.id;
          const isPeeking = peekRevId === block.id && block.pendingRevision;

          return (
            <div key={block.id}>
              {showTopic && (
                <div className="row topic-row">
                  <span className="ts">{formatTime(block.timestampSec)}</span>
                  <span className="mark" />
                  <div className="text">
                    <div className="topic-rule" />
                    <h2 className="topic-title">
                      {block.isAgendaContinuation ? `↩ ${block.agendaTitle} (계속)` : block.agendaTitle}
                    </h2>
                  </div>
                  <span className="rev" />
                  <span className="ledger" />
                </div>
              )}

              <div
                className={`row${block.status === 'forming' ? ' forming' : ''}${block.flagged ? ' flagged' : ''}${highlightedBlockId === block.id ? ' flash' : ''}`}
              >
                <button
                  type="button"
                  className="ts"
                  onClick={() => onPlayAt(block.timestampSec)}
                  title="3초 원음"
                >
                  {formatTime(block.timestampSec)}
                </button>

                <span className="mark">
                  <ProvenanceGlyph provenance={block.provenance} />
                </span>

                <div className="text">
                  {sp && (
                    <button
                      type="button"
                      className={`spk-runin${sp.isNamed ? '' : ' unnamed'}${showSpeaker ? '' : ' quiet'}`}
                      onClick={(ev) => openSpeakerPicker(block, ev.currentTarget.getBoundingClientRect())}
                      title="클릭해 화자 변경"
                    >
                      {sp.name}
                    </button>
                  )}
                  {isEditing ? (
                    <input
                      className="composer-inp"
                      value={editDraft}
                      autoFocus
                      onChange={(e) => setEditDraft(e.target.value)}
                      onBlur={() => {
                        if (editDraft.trim() && editDraft.trim() !== block.text) {
                          onEditBlock(block.id, editDraft);
                        }
                        setEditingId(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          if (editDraft.trim()) onEditBlock(block.id, editDraft);
                          setEditingId(null);
                        } else if (e.key === 'Escape') {
                          setEditingId(null);
                        }
                      }}
                    />
                  ) : (
                    renderBlockText(block)
                  )}
                </div>

                <div className="rev">
                  {block.pendingRevision && (
                    <button
                      type="button"
                      className="rev-tick"
                      aria-label="다듬기 반영"
                      onMouseEnter={() => setPeekRevId(block.id)}
                      onMouseLeave={() => setPeekRevId(null)}
                      onClick={() => onAcceptRevision(block.id)}
                    />
                  )}
                </div>

                <div className="ledger">
                  {focusQuestion && focusQuestion.blockId === block.id ? (
                    <div className="fq-box" role="group" aria-label="의심 표현 확인">
                      <span className="fq-gist">
                        <i className="amber-dot" />
                        {focusQuestion.gist}
                      </span>
                      {focusQuestion.options.map((opt, idx) => (
                        <button
                          type="button"
                          key={opt.value}
                          className="fq-opt"
                          onClick={() => onResolveQuestion(idx)}
                        >
                          <span className="mono">{idx + 1}</span>
                          <span>{opt.label}</span>
                        </button>
                      ))}
                    </div>
                  ) : (isPeeking || block.flagged || block.gapDetected || block.showAmberDot || ledgerLabel || block.revisedOnce) ? (
                    <div className="ledger-line">
                      {isPeeking ? (
                        <span>→ {block.pendingRevision}</span>
                      ) : (
                        <>
                          {block.flagged && <span className="ledger-flag">⚑</span>}
                          {!block.flagged && block.showAmberDot && (
                            <button
                              type="button"
                              className="amber-dot"
                              aria-label="3초 원음 확인"
                              onClick={() => onPlayAt(block.timestampSec)}
                            />
                          )}
                          {block.gapDetected && <span className="gap-glyph" title="누락 의심" />}
                          {ledgerLabel && <span>{ledgerLabel}</span>}
                          {block.revisedOnce && <span className="rev-mark" title="다듬어짐">↻</span>}
                        </>
                      )}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          );
        })}

        {/* Quiet Tail row — shows ONLY already-spoken words (+450ms realistic ASR lag) */}
        {(isRecording || interimText) && (
          <div className="row forming" ref={tailEndRef}>
            <span className="ts">{formatTime(elapsedSec)}</span>
            <span className="mark" />
            <div className="text">
              {activeSpeaker && (
                <span className={`spk-runin${activeSpeaker.isNamed ? '' : ' unnamed'}`}>
                  {activeSpeaker.name}
                </span>
              )}
              <span>{interimText}</span>
              <span className="tail-caret" aria-hidden="true" />
            </div>
            <span className="rev" />
            <span className="ledger" />
          </div>
        )}

        {/* Deterministic 1-line Composer directly below tail */}
        {composerOpen && (
          <div className="row composer-row">
            <span className="ts">{formatTime(Math.max(0, elapsedSec - 10))}</span>
            <span className="mark">
              <ProvenanceGlyph provenance="human" />
            </span>
            <div className="composer-wrap">
              <input
                ref={composerRef}
                className="composer-inp"
                value={composerText}
                placeholder="@화자 · /안건 · /결정 · !사실 · - 할 일"
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => onComposerChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    if (pendingDestructive) onConfirmDestructive();
                    else onComposerSubmit();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    if (pendingDestructive) onCancelDestructive();
                    else onComposerClose();
                  }
                }}
              />
              {parsedEcho && !pendingDestructive && (
                <div className="composer-echo">{parsedEcho}</div>
              )}
              {pendingDestructive && (
                <div className="destructive-bar">
                  <span>→ {pendingDestructive.previewLabel}</span>
                  <span>
                    <button type="button" className="txt" onClick={onConfirmDestructive}>
                      적용 <kbd>↵</kbd>
                    </button>
                    {' · '}
                    <button type="button" className="txt" onClick={onCancelDestructive}>
                      취소 <kbd>Esc</kbd>
                    </button>
                  </span>
                </div>
              )}
            </div>
            <span className="rev" />
            <span className="ledger" />
          </div>
        )}

        {errorMessage && (
          <div className="row">
            <p className="err-inline">{errorMessage}</p>
          </div>
        )}
      </main>

      {/* 1-click inline word/glossary popover directly on Living Minutes */}
      {wordPop && (
        <form
          className="pop"
          style={{ left: wordPop.x, top: wordPop.y, width: 276 }}
          onSubmit={submitWordFix}
        >
          <input
            ref={popInputRef}
            value={wordPop.value}
            onChange={(e) => setWordPop({ ...wordPop, value: e.target.value })}
            spellCheck={false}
            autoComplete="off"
            aria-label="단어 교정"
          />
          <button
            type="button"
            className="txt"
            style={{ fontSize: 11, whiteSpace: 'nowrap' }}
            title="이 단어부터 다음 화자 턴으로 분리"
            onClick={() => {
              onSplitTurnAtTerm(wordPop.blockId, wordPop.term);
              setWordPop(null);
            }}
          >
            화자분리
          </button>
          <kbd>↵</kbd>
        </form>
      )}

      {/* 1-click inline speaker switcher directly on Living Minutes */}
      {speakerPop && (
        <div
          className="spk-pop"
          style={{ left: speakerPop.x, top: speakerPop.y }}
          role="menu"
          aria-label="화자 변경"
        >
          {speakers.slice(0, 6).map((sp) => (
            <button
              type="button"
              key={sp.id}
              className={`spk-opt${sp.id === speakerPop.currentSpeakerId ? ' active' : ''}`}
              onClick={() => {
                onReassignSpeaker(speakerPop.blockId, sp.id, false);
                setSpeakerPop(null);
              }}
            >
              <span className="mono">{sp.key}</span>
              <span>{sp.name}</span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}
