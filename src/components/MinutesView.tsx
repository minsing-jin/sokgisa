import { useState } from 'react';
import { exportStructuredMinutesMarkdown } from '../engine/agenticMinutes';
import { exportLivingMinutesMarkdown } from '../engine/livingMinutes';
import type {
  LedgerItem,
  MinutesBlock,
  MinutesDocument,
  Provenance,
  StructuredMinutesItem,
} from '../types/meeting';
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

/** One printed line of the document, whichever pipeline produced it. */
interface DocRow {
  id: string;
  timestampSec: number;
  provenance: Provenance;
  who?: string;
  text: string;
  kind?: 'decision' | 'action';
  note?: string;
  flagged?: boolean;
}

interface DocBody {
  keyRows: DocRow[];
  sections: Array<{ title: string; rows: DocRow[] }>;
}

function rowFromItem(item: StructuredMinutesItem): DocRow {
  return {
    id: item.id,
    timestampSec: item.timestampSec,
    provenance: item.provenance,
    who: item.speakers.join(' · '),
    text: item.summary,
    kind: item.kind === 'point' ? undefined : item.kind,
    note: item.proofreadNote,
  };
}

function buildBody(doc: MinutesDocument, groupByAgenda: boolean): DocBody {
  if (doc.structuredItems && doc.structuredItems.length > 0) {
    const items = doc.structuredItems;
    const keyRows = [
      ...items.filter((i) => i.kind === 'decision'),
      ...items.filter((i) => i.kind === 'action'),
    ].map(rowFromItem);
    if (!groupByAgenda) {
      return { keyRows, sections: [{ title: '전체 기록', rows: items.map(rowFromItem) }] };
    }
    const byAgenda = new Map<string, DocRow[]>();
    for (const item of items) {
      if (item.kind !== 'point') continue;
      const key = item.agenda || '주요 논의';
      const rows = byAgenda.get(key);
      if (rows) rows.push(rowFromItem(item));
      else byAgenda.set(key, [rowFromItem(item)]);
    }
    return { keyRows, sections: Array.from(byAgenda, ([title, rows]) => ({ title, rows })) };
  }

  const speakerNames = new Map(doc.speakers.map((s) => [s.id, s.name]));
  const rowFromLedger = (l: LedgerItem): DocRow => ({
    id: l.id,
    timestampSec: l.timestampSec,
    provenance: l.provenance,
    who: l.speakerId && speakerNames.get(l.speakerId),
    text: l.text,
    kind: l.kind,
  });
  const rowFromBlock = (b: MinutesBlock): DocRow => ({
    id: b.id,
    timestampSec: b.timestampSec,
    provenance: b.provenance,
    who: speakerNames.get(b.speakerId),
    text: b.text,
    note: b.revisedOnce ? '다듬어짐' : undefined,
    flagged: b.flagged,
  });
  return {
    keyRows: [...doc.decisions, ...doc.actions].map(rowFromLedger),
    sections: groupByAgenda
      ? doc.byAgenda.map((g) => ({ title: g.agendaTitle, rows: g.blocks.map(rowFromBlock) }))
      : [{ title: '기록', rows: doc.blocks.map(rowFromBlock) }],
  };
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

  const body = doc && buildBody(doc, groupByAgenda);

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

  const renderRow = (row: DocRow) => (
    <div className="row" key={row.id}>
      <button
        type="button"
        className="ts"
        onClick={() => onPlayAt(row.timestampSec)}
        title="3초 원음 재생"
      >
        {formatTime(row.timestampSec)} <b>▶</b>
      </button>
      <span className="mark">
        <ProvenanceGlyph provenance={row.provenance} />
      </span>
      <div className="text">
        <div className="m-line">
          {row.kind && (
            <span className={`m-kind ${row.kind}`}>
              {row.kind === 'decision' ? '결정' : '할 일'}
            </span>
          )}
          <span className="m-summary">
            {row.who && <span className="spk-runin">{row.who}</span>}
            {row.text}
          </span>
        </div>
        {(row.flagged || row.note) && (
          <div className="m-meta-row">
            {row.flagged && <span className="ledger-flag">⚑ 표시한 순간</span>}
            {row.note && <span className="m-proof">↻ {row.note}</span>}
          </div>
        )}
      </div>
    </div>
  );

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

      {doc && body && (
        <article className="sheet">
          <div className="row row-head">
            <div className="doc-head">
              <textarea
                className="doc-title-inp"
                rows={2}
                value={title}
                onChange={(e) => onTitleChange(e.target.value)}
                aria-label="회의 제목"
              />
              <p className="doc-meta">
                <span className="mono">{doc.dateIso}</span>
                <span className="mono">{formatTime(doc.durationSec)}</span>
                <span className="doc-verified">검증 {doc.verifiedPercent}%</span>
                {speakerSummary && <span>{speakerSummary}</span>}
              </p>
            </div>
          </div>

          {body.keyRows.length > 0 && (
            <section className="m-sec m-sec-key">
              <h2 className="m-sec-label">
                핵심 결정 · 할 일
                <span className="m-count mono">{body.keyRows.length}</span>
              </h2>
              {body.keyRows.map(renderRow)}
            </section>
          )}

          {body.sections.map((section) => (
            <section className="m-sec" key={section.title}>
              <h2 className="topic-title">{section.title}</h2>
              {section.rows.map(renderRow)}
            </section>
          ))}

          {doc.structuredItems && doc.structuredItems.length > 0 && doc.mermaid && (
            <section className="m-sec m-sec-diagram">
              <MermaidDiagram code={doc.mermaid} />
            </section>
          )}
        </article>
      )}
    </section>
  );
}
