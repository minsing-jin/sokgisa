import { useState } from 'react';
import type { StructuredMinutesItem } from '../types/meeting';
import { formatTime } from '../types/meeting';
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
}: LiveMinutesViewProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const flashSet = new Set(flashedIds);

  const decisions = items.filter((i) => i.kind === 'decision');
  const actions = items.filter((i) => i.kind === 'action');

  // Group all items by agenda in arrival order
  const agendaOrder: string[] = [];
  const byAgenda = new Map<string, StructuredMinutesItem[]>();
  for (const item of items) {
    const key = item.agenda || '주요 논의';
    if (!byAgenda.has(key)) {
      agendaOrder.push(key);
      byAgenda.set(key, []);
    }
    byAgenda.get(key)!.push(item);
  }

  const renderItem = (item: StructuredMinutesItem) => {
    const isExpanded = expandedId === item.id;
    const isFlashed = flashSet.has(item.id);
    const kindLabel =
      item.kind === 'decision' ? '결정' : item.kind === 'action' ? '할 일' : '';

    return (
      <div
        key={item.id}
        className={`m-item${isFlashed ? ' flash' : ''}`}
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
          <button
            type="button"
            className="m-text"
            onClick={() => setExpandedId(isExpanded ? null : item.id)}
            title="클릭해 원문 근거 보기"
          >
            {item.speakers.length > 0 && (
              <span className="spk-runin">{item.speakers.join(' · ')}</span>
            )}
            <span>{item.summary}</span>
          </button>

          <div className="m-meta-row">
            {kindLabel && <span className="m-kind">{kindLabel}</span>}
            {item.proofreadNote && (
              <span className="m-proof">↻ {item.proofreadNote}</span>
            )}
          </div>

          {isExpanded && item.rawEvidence && (
            <div className="m-evidence">
              {item.rawEvidence.split('\n').map((line, i) => (
                <div key={i}>{line}</div>
              ))}
            </div>
          )}
        </div>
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
          <section className="m-sec">
            <h3 className="m-sec-label">핵심 결정 · 할 일</h3>
            {decisions.map(renderItem)}
            {actions.map(renderItem)}
          </section>
        )}

        {/* Agenda-grouped Live Structured Minutes */}
        {agendaOrder.map((agenda) => (
          <section className="m-sec" key={agenda}>
            <div className="topic-rule" />
            <h2 className="topic-title" style={{ marginBottom: 12 }}>
              {agenda}
            </h2>
            {(byAgenda.get(agenda) ?? []).map(renderItem)}
          </section>
        ))}

        {/* Future-ready Mermaid Diagram Slot (populated via Steering Chat) */}
        {mermaid && (
          <section className="m-sec">
            <div className="topic-rule" />
            <h3 className="m-sec-label">구조도 (Mermaid)</h3>
            <pre className="mermaid-box">
              <code>{mermaid}</code>
            </pre>
          </section>
        )}

        {/* Quiet live listening tail */}
        {(isRecording || interimText) && (
          <div className="m-tail">
            <span className="ts mono">{formatTime(elapsedSec)}</span>
            <span className="mark" />
            <div className="m-tail-text">
              {activeSpeakerName && <span className="spk-runin">{activeSpeakerName}</span>}
              <span>{interimText || '듣고 있습니다'}</span>
              <span className="tail-caret" aria-hidden="true" />
            </div>
          </div>
        )}

        {!isRecording && items.length === 0 && (
          <p className="agentic-empty">
            오른쪽 위 <b>녹음</b>을 누르거나, 설정에서 오디오 파일을 올려 시작하세요. AI가 말소리를 실시간 회의록으로 정리하고, 오른쪽 채팅으로 바로 조향할 수 있습니다.
          </p>
        )}

        {errorMessage && <p className="err-inline">{errorMessage}</p>}
      </div>
    </main>
  );
}
