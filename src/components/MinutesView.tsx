import { useState } from 'react';
import { exportStructuredMinutesMarkdown } from '../engine/agenticMinutes';
import { exportLivingMinutesMarkdown } from '../engine/livingMinutes';
import type { MinutesBlock, MinutesDocument } from '../types/meeting';
import { formatTime } from '../types/meeting';
import { MermaidDiagram } from './MermaidDiagram';
import { ProvenanceGlyph } from './ProvenanceGlyph';
interface MinutesViewProps {
  active: boolean;
  doc: MinutesDocument | null;
  title: string;
  onTitleChange: (title: string) => void;
  onPlayAt: (sec: number) => void;
  onBack: () => void;
}

export function MinutesView({
  active,
  doc,
  title,
  onTitleChange,
  onPlayAt,
  onBack,
}: MinutesViewProps) {
  const [groupByAgenda, setGroupByAgenda] = useState(true);
  const [copied, setCopied] = useState(false);

  const speakerMap = new Map((doc?.speakers ?? []).map((s) => [s.id, s.name]));

  const buildMarkdown = () => {
    if (!doc) return '';
    if (doc.structuredItems && doc.structuredItems.length > 0) {
      return exportStructuredMinutesMarkdown({
        title,
        dateIso: doc.dateIso,
        durationSec: doc.durationSec,
        items: doc.structuredItems,
        mermaid: doc.mermaid,
        glossary: doc.glossary,
      });
    }
    return exportLivingMinutesMarkdown({ ...doc, title }, groupByAgenda);
  };

  const handleCopy = async () => {
    if (!doc) return;
    try {
      await navigator.clipboard.writeText(buildMarkdown());
    } catch {
      // Fallback when clipboard unavailable
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1400);
  };

  const handleExport = () => {
    if (!doc) return;
    const md = buildMarkdown();
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(title || 'minutes').replace(/\s+/g, '-')}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const renderBlockRow = (b: MinutesBlock) => {
    const who = speakerMap.get(b.speakerId);
    return (
      <div className="row" key={b.id}>
        <button type="button" className="ts" onClick={() => onPlayAt(b.timestampSec)}>
          {formatTime(b.timestampSec)} <b>▶</b>
        </button>
        <span className="mark">
          <ProvenanceGlyph provenance={b.provenance} />
        </span>
        <div className="text">
          {who && <span className="spk-runin">{who}</span>}
          {b.text}
        </div>
        <span className="rev" />
        <div className="ledger">
          {(b.flagged || b.revisedOnce) && (
            <div className="ledger-line">
              {b.flagged && <span className="ledger-flag">⚑</span>}
              {b.revisedOnce && <span className="rev-mark">↻</span>}
            </div>
          )}
        </div>
      </div>
    );
  };

  const speakerSummary = doc?.speakers
    .slice(0, 4)
    .map((s) => s.name)
    .join(' · ');

  return (
    <section className={`view${active ? ' on' : ''}`} aria-label="회의록" aria-hidden={!active}>
      <header className="bar">
        <button type="button" className="txt" onClick={onBack} aria-label="확인으로">
          ←
        </button>
        <div className="bar-right">
          <button
            type="button"
            className="txt"
            aria-pressed={groupByAgenda}
            onClick={() => setGroupByAgenda(!groupByAgenda)}
          >
            {groupByAgenda ? '안건별' : '시간순'}
          </button>
          <button type="button" className="txt" onClick={() => void handleCopy()}>
            {copied ? '복사됨' : '복사'}
          </button>
          <button type="button" className="txt" onClick={handleExport}>
            내보내기
          </button>
        </div>
      </header>

      {doc && (
        <article className="sheet">
          <div className="row">
            <div className="doc-head">
              <p className="doc-meta mono">
                {doc.dateIso} · {formatTime(doc.durationSec)} · 검증 {doc.verifiedPercent}%
                {speakerSummary ? ` · ${speakerSummary}` : ''}
              </p>
              <textarea
                className="doc-title-inp"
                rows={2}
                value={title}
                onChange={(e) => onTitleChange(e.target.value)}
                aria-label="회의 제목"
              />
            </div>
          </div>

          {doc.structuredItems && doc.structuredItems.length > 0 ? (
            <>
              {(() => {
                const decisions = doc.structuredItems.filter((i) => i.kind === 'decision');
                const actions = doc.structuredItems.filter((i) => i.kind === 'action');
                const discussionItems = groupByAgenda
                  ? doc.structuredItems.filter((i) => i.kind === 'point')
                  : doc.structuredItems;
                const agendaOrder: string[] = [];
                const byAgenda = new Map<string, typeof doc.structuredItems>();
                for (const item of discussionItems) {
                  const key = item.agenda || '주요 논의';
                  if (!byAgenda.has(key)) {
                    agendaOrder.push(key);
                    byAgenda.set(key, []);
                  }
                  byAgenda.get(key)!.push(item);
                }
                const renderItem = (item: (typeof doc.structuredItems)[number]) => (
                  <div className="row" key={item.id}>
                    <button type="button" className="ts" onClick={() => onPlayAt(item.timestampSec)}>
                      {formatTime(item.timestampSec)} <b>▶</b>
                    </button>
                    <span className="mark">
                      <ProvenanceGlyph provenance={item.provenance} />
                    </span>
                    <div className="text">
                      {item.speakers.length > 0 && (
                        <span className="spk-runin">{item.speakers.join(' · ')}</span>
                      )}
                      {item.summary}
                    </div>
                    <span className="rev" />
                    <div className="ledger">
                      {(item.kind !== 'point' || item.proofreadNote) && (
                        <div className="ledger-line">
                          {item.kind === 'decision' ? '결정' : item.kind === 'action' ? '할 일' : ''}
                          {item.proofreadNote && <span className="rev-mark"> ↻</span>}
                        </div>
                      )}
                    </div>
                  </div>
                );
                return (
                  <>
                    {decisions.length > 0 && (
                      <>
                        <div className="row">
                          <h2 className="sec-label">핵심 결정</h2>
                        </div>
                        {decisions.map(renderItem)}
                      </>
                    )}
                    {actions.length > 0 && (
                      <>
                        <div className="row">
                          <h2 className="sec-label">할 일</h2>
                        </div>
                        {actions.map(renderItem)}
                      </>
                    )}
                    {groupByAgenda ? (
                      agendaOrder.map((agenda) => (
                        <div key={agenda}>
                          <div className="row topic-row">
                            <span className="ts" />
                            <span className="mark" />
                            <div className="text">
                              <div className="topic-rule" />
                              <h2 className="topic-title">{agenda}</h2>
                            </div>
                            <span className="rev" />
                            <span className="ledger" />
                          </div>
                          {(byAgenda.get(agenda) ?? []).map(renderItem)}
                        </div>
                      ))
                    ) : (
                      <>
                        <div className="row">
                          <h2 className="sec-label">전체 기록</h2>
                        </div>
                        {doc.structuredItems.map(renderItem)}
                      </>
                    )}
                    {doc.mermaid && (
                      <div className="row">
                        <span className="ts" />
                        <span className="mark" />
                        <div className="text">
                          <div className="topic-rule" />
                          <MermaidDiagram code={doc.mermaid} />
                        </div>
                        <span className="rev" />
                        <span className="ledger" />
                      </div>
                    )}
                  </>
                );
              })()}
            </>
          ) : (
            <>
              {doc.decisions.length > 0 && (
                <>
                  <div className="row">
                    <h2 className="sec-label">결정</h2>
                  </div>
                  {doc.decisions.map((d) => (
                    <div className="row" key={d.id}>
                      <button type="button" className="ts" onClick={() => onPlayAt(d.timestampSec)}>
                        {formatTime(d.timestampSec)} <b>▶</b>
                      </button>
                      <span className="mark">
                        <ProvenanceGlyph provenance={d.provenance} />
                      </span>
                      <div className="text">
                        {d.speakerId && speakerMap.get(d.speakerId) && (
                          <span className="spk-runin">{speakerMap.get(d.speakerId)}</span>
                        )}
                        {d.text}
                      </div>
                      <span className="rev" />
                      <div className="ledger">
                        <div className="ledger-line">결정</div>
                      </div>
                    </div>
                  ))}
                </>
              )}

              {doc.actions.length > 0 && (
                <>
                  <div className="row">
                    <h2 className="sec-label">할 일</h2>
                  </div>
                  {doc.actions.map((a) => (
                    <div className="row" key={a.id}>
                      <button type="button" className="ts" onClick={() => onPlayAt(a.timestampSec)}>
                        {formatTime(a.timestampSec)} <b>▶</b>
                      </button>
                      <span className="mark">
                        <ProvenanceGlyph provenance={a.provenance} />
                      </span>
                      <div className="text">
                        {a.speakerId && speakerMap.get(a.speakerId) && (
                          <span className="spk-runin">{speakerMap.get(a.speakerId)}</span>
                        )}
                        {a.text}
                      </div>
                      <span className="rev" />
                      <div className="ledger">
                        <div className="ledger-line">할 일</div>
                      </div>
                    </div>
                  ))}
                </>
              )}

              {groupByAgenda ? (
                doc.byAgenda.map((group) => (
                  <div key={group.agendaTitle}>
                    <div className="row topic-row">
                      <span className="ts" />
                      <span className="mark" />
                      <div className="text">
                        <div className="topic-rule" />
                        <h2 className="topic-title">{group.agendaTitle}</h2>
                      </div>
                      <span className="rev" />
                      <span className="ledger" />
                    </div>
                    {group.blocks.map(renderBlockRow)}
                  </div>
                ))
              ) : (
                <>
                  <div className="row">
                    <h2 className="sec-label">기록</h2>
                  </div>
                  {doc.blocks.map(renderBlockRow)}
                </>
              )}
            </>
          )}
        </article>
      )}
    </section>
  );
}
