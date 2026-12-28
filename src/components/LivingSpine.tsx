import { useEffect, useMemo, useRef, useState } from 'react';
import { parseComposerInput, type ParsedCommand } from '../engine/composerParser';
import type {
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
  errorMessage: string | null;
  onComposerChange: (v: string) => void;
  onComposerSubmit: () => void;
  onComposerClose: () => void;
  onConfirmDestructive: () => void;
  onCancelDestructive: () => void;
  onPlayAt: (sec: number) => void;
  onAcceptRevision: (blockId: string) => void;
  onEditBlock: (blockId: string, text: string) => void;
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
  errorMessage,
  onComposerChange,
  onComposerSubmit,
  onComposerClose,
  onConfirmDestructive,
  onCancelDestructive,
  onPlayAt,
  onAcceptRevision,
  onEditBlock,
}: LivingSpineProps) {
  const composerRef = useRef<HTMLInputElement | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [peekRevId, setPeekRevId] = useState<string | null>(null);

  const speakerMap = new Map(speakers.map((s) => [s.id, s]));
  const ledgerByBlock = new Map<string, LedgerItem>();
  for (const item of ledger) {
    if (item.blockId) ledgerByBlock.set(item.blockId, item);
  }

  const parsedEcho = useMemo(() => parseComposerInput(composerText)?.echo ?? '', [composerText]);

  useEffect(() => {
    if (composerOpen) {
      composerRef.current?.focus();
    }
  }, [composerOpen]);

  const visibleBlocks = blocks.filter((b) => !b.pruned);
  const activeSpeaker = speakerMap.get(activeSpeakerId);

  let prevAgenda = '';
  let prevSpeaker = '';

  return (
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
                {showSpeaker && sp && (
                  <span className={`spk-runin${sp.isNamed ? '' : ' unnamed'}`}>
                    {sp.name}
                  </span>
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
                  <span
                    onDoubleClick={() => {
                      setEditingId(block.id);
                      setEditDraft(block.text);
                    }}
                  >
                    {block.text}
                  </span>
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
                {(isPeeking || block.flagged || block.gapDetected || block.showAmberDot || ledgerLabel || block.revisedOnce) && (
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
                )}
              </div>
            </div>
          </div>
        );
      })}

      {/* Quiet Tail row (§6.3) */}
      {(isRecording || interimText) && (
        <div className="row forming">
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

      {/* Deterministic 1-line Composer directly below tail (§6.10) */}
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
  );
}
