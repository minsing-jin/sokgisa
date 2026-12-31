import { useEffect, useRef, useState } from 'react';
import type { StructuredMinutesItem } from '../types/meeting';
import { formatTime } from '../types/meeting';
import { MermaidDiagram } from './MermaidDiagram';
import { ProvenanceGlyph } from './ProvenanceGlyph';

interface LiveMinutesViewProps {
  title: string;
  items: StructuredMinutesItem[];
  mermaid?: string;
  interimText: string;
  activeSpeakerName?: string;
  elapsedSec: number;
  isRecording: boolean;
  isSyncingAgent: boolean;
  flashedIds: string[];
  errorMessage: string | null;
  onTitleChange: (title: string) => void;
  onPlayAt: (sec: number) => void;
  pinnedItemId?: string | null;
  onPinItem?: (id: string | null) => void;
  autoDiagram?: boolean;
}

/** Evidence lines arrive as "[00:14] 화자: 발언", "[00:14 / 14s] 화자: 발언" or "[Steering] 지시". */
function EvidenceLine({ line }: { line: string }) {
  const spoken = line.match(/^\[(\d+:\d{2})(?:\s*\/[^\]]*)?\]\s*([^:]{1,24}):\s*(.*)$/);
  if (spoken) {
    return (
      <div className="m-quote">
        <span className="m-quote-src">
          <span className="mono">{spoken[1]}</span> {spoken[2]}
        </span>
        <span>{spoken[3]}</span>
      </div>
    );
  }
  const tagged = line.match(/^\[([^\]]+)\]\s*(.*)$/);
  return (
    <div className="m-quote">
      {tagged && <span className="m-quote-src">{tagged[1]}</span>}
      <span>{tagged ? tagged[2] : line}</span>
    </div>
  );
}

export function LiveMinutesView({
  title,
  items,
  mermaid,
  interimText,
  activeSpeakerName,
  elapsedSec,
  isRecording,
  isSyncingAgent,
  flashedIds,
  errorMessage,
  onTitleChange,
  onPlayAt,
  pinnedItemId = null,
  onPinItem,
  autoDiagram = false,
}: LiveMinutesViewProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [tailCollapsed, setTailCollapsed] = useState(false);
  const flashSet = new Set(flashedIds);
  const diagramRef = useRef<HTMLElement>(null);
  const hadDiagram = useRef(false);

  // Bring a requested diagram into view; automatic refreshes must not steal the reader's scroll
  useEffect(() => {
    if (mermaid && (!hadDiagram.current || !autoDiagram)) {
      diagramRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
    hadDiagram.current = Boolean(mermaid);
  }, [mermaid]); // eslint-disable-line react-hooks/exhaustive-deps

  const decisions = items.filter((i) => i.kind === 'decision');
  const actions = items.filter((i) => i.kind === 'action');
  const discussionItems = items.filter((i) => i.kind === 'point');

  // Group discussion points by agenda in arrival order (avoid duplicating pinned decisions/actions)
  const agendaOrder: string[] = [];
  const byAgenda = new Map<string, StructuredMinutesItem[]>();
  for (const item of discussionItems) {
    const key = item.agenda || '주요 논의';
    if (!byAgenda.has(key)) {
      agendaOrder.push(key);
      byAgenda.set(key, []);
    }
    byAgenda.get(key)!.push(item);
  }

  const interimWords = interimText.split(/\s+/).filter(Boolean);

  const renderItem = (item: StructuredMinutesItem) => {
    const isExpanded = expandedId === item.id;
    const isFlashed = flashSet.has(item.id);
    const isPinned = pinnedItemId === item.id;

    return (
      <div
        key={item.id}
        className={`m-item${isFlashed ? ' flash' : ''}${isExpanded ? ' expanded' : ''}${isPinned ? ' pinned' : ''}`}
      >
        <button
          type="button"
          className="ts"
          onClick={() => onPlayAt(item.timestampSec)}
          title="3초 원음 재생"
        >
          {formatTime(item.timestampSec)} <b>▶</b>
        </button>

        <span className="mark">
          <ProvenanceGlyph provenance={item.provenance} />
        </span>

        <div className="m-body">
          <div className="m-line">
            {item.kind !== 'point' && (
              <span className={`m-kind ${item.kind}`}>
                {item.kind === 'decision' ? '결정' : '할 일'}
              </span>
            )}
            <button
              type="button"
              className="m-text"
              onClick={() => setExpandedId(isExpanded ? null : item.id)}
              aria-expanded={isExpanded}
              title="클릭해 원문 근거 보기"
              data-hint={item.rawEvidence ? (isExpanded ? '접기' : '원문 보기') : undefined}
            >
              <span className="m-summary">
                {item.speakers.length > 0 && (
                  <span className="spk-runin">{item.speakers.join(' · ')}</span>
                )}
                <span>{item.summary}</span>
              </span>
            </button>
          </div>

          {item.proofreadNote && (
            <div className="m-meta-row">
              <span className="m-proof">↻ {item.proofreadNote}</span>
            </div>
          )}

          {isExpanded && item.rawEvidence && (
            <div className="m-evidence">
              {item.rawEvidence
                .split('\n')
                .filter((line) => line.trim())
                .map((line, i) => (
                  <EvidenceLine key={i} line={line} />
                ))}
            </div>
          )}
        </div>

        {onPinItem && (
          <button
            type="button"
            className="m-pin"
            aria-pressed={isPinned}
            onClick={() => onPinItem(isPinned ? null : item.id)}
            title={isPinned ? '조향 대상 해제' : '다음 지시를 이 항목에 적용'}
          >
            이 항목 조향
          </button>
        )}
      </div>
    );
  };

  return (
    <main className="agentic-canvas">
      <div className="agentic-paper">
        <div className="agentic-head">
          <input
            className="agentic-title"
            value={title}
            onChange={(e) => onTitleChange(e.target.value)}
            aria-label="회의 제목"
          />
          {isSyncingAgent && <span className="agentic-sync">정리 중…</span>}
        </div>

        {/* Live Highlights: Decisions & Action Items at a glance */}
        {(decisions.length > 0 || actions.length > 0) && (
          <section className="m-sec m-sec-key">
            <h3 className="m-sec-label">
              핵심 결정 · 할 일
              <span className="m-count mono">{decisions.length + actions.length}</span>
            </h3>
            {decisions.map(renderItem)}
            {actions.map(renderItem)}
          </section>
        )}

        {/* Live Rendered Mermaid Diagram on the Left Canvas — above the agendas so new bullets never push it off screen */}
        {mermaid && (
          <section ref={diagramRef} className="m-sec m-sec-diagram">
            <MermaidDiagram code={mermaid} />
          </section>
        )}

        {/* Agenda-grouped Live Structured Minutes */}
        {agendaOrder.map((agenda) => (
          <section className="m-sec" key={agenda}>
            <h2 className="topic-title">{agenda}</h2>
            {(byAgenda.get(agenda) ?? []).map(renderItem)}
          </section>
        ))}

        {!isRecording && items.length === 0 && (
          <p className="agentic-empty">
            오른쪽 위 <b>녹음</b>을 누르거나, 설정에서 오디오 파일을 올려 시작하세요. AI가 말소리를 실시간 회의록으로 정리하고, 오른쪽 채팅으로 바로 조향할 수 있습니다.
          </p>
        )}

        {errorMessage && <p className="err-inline">{errorMessage}</p>}

        {/* Live Transcription Bar: docked to the bottom; collapses to a one-line chip */}
        {(isRecording || interimText) && (
          <div className={`m-tail${tailCollapsed ? ' collapsed' : ''}`}>
            <div className="m-tail-head">
              <span className="m-tail-badge">
                <i className="live-pulse" aria-hidden="true" />
                LIVE STT
              </span>
              {activeSpeakerName && <span className="m-tail-speaker">{activeSpeakerName}</span>}
              {tailCollapsed && interimWords.length > 0 && (
                <span className="m-tail-peek">{interimWords.slice(-6).join(' ')}</span>
              )}
              <span className="m-tail-time mono">{formatTime(elapsedSec)}</span>
              <button
                type="button"
                className="m-tail-toggle"
                aria-expanded={!tailCollapsed}
                onClick={() => setTailCollapsed((v) => !v)}
                title={tailCollapsed ? '실시간 전사 펼치기' : '실시간 전사 접기'}
              >
                {tailCollapsed ? '펼치기' : '접기'}
              </button>
            </div>
            {!tailCollapsed && (
              <div className={`m-tail-text${interimWords.length > 0 ? '' : ' idle'}`}>
                <p>
                  {/* Index keys: only newly heard words mount, so only they animate in */}
                  {interimWords.length > 0
                    ? interimWords.map((word, i) => (
                        <span key={i}>
                          <span
                            className={`stt-word${i === interimWords.length - 1 ? ' fresh' : ''}`}
                          >
                            {word}
                          </span>{' '}
                        </span>
                      ))
                    : '음성을 실시간으로 받아적고 있습니다…'}
                  <span className="tail-caret" aria-hidden="true" />
                </p>
              </div>
            )}
          </div>
        )}
      </div>
    </main>
  );
}
