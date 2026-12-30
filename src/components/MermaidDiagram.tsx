import { useMemo, useState } from 'react';

interface MermaidDiagramProps {
  code: string;
}

interface ParsedNode {
  id: string;
  label: string;
  shape: 'rect' | 'round' | 'diamond';
}

interface ParsedEdge {
  from: string;
  to: string;
  label?: string;
  dashed?: boolean;
}

interface ParsedFlow {
  direction: 'LR' | 'TD';
  nodes: ParsedNode[];
  edges: ParsedEdge[];
}

function parseNodeToken(raw: string): ParsedNode | null {
  const clean = raw.trim();
  if (!clean) return null;
  const mRect = clean.match(/^([A-Za-z0-9_가-힣]+)\s*\[([^\]]+)\]$/);
  if (mRect) return { id: mRect[1], label: mRect[2].replace(/^["']|["']$/g, '').trim(), shape: 'rect' };
  const mRound = clean.match(/^([A-Za-z0-9_가-힣]+)\s*\(([^)]+)\)$/);
  if (mRound) return { id: mRound[1], label: mRound[2].replace(/^["']|["']$/g, '').trim(), shape: 'round' };
  const mDia = clean.match(/^([A-Za-z0-9_가-힣]+)\s*\{([^}]+)\}$/);
  if (mDia) return { id: mDia[1], label: mDia[2].replace(/^["']|["']$/g, '').trim(), shape: 'diamond' };
  const mBare = clean.match(/^([A-Za-z0-9_가-힣]+)$/);
  if (mBare) return { id: mBare[1], label: mBare[1], shape: 'rect' };
  return null;
}

function parseMermaidFlow(code: string): ParsedFlow | null {
  const lines = code
    .replace(/^```(?:mermaid)?\s*/i, '')
    .replace(/```\s*$/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('%%'));
  if (lines.length === 0) return null;

  const header = lines[0].match(/^(?:flowchart|graph)\s+(LR|RL|TD|TB)\b/i);
  const direction: 'LR' | 'TD' = header && /^LR|RL$/i.test(header[1]) ? 'LR' : 'TD';
  const startIdx = header ? 1 : 0;

  const nodeMap = new Map<string, ParsedNode>();
  const edges: ParsedEdge[] = [];

  const upsert = (n: ParsedNode) => {
    const existing = nodeMap.get(n.id);
    if (!existing || (existing.label === existing.id && n.label !== n.id)) {
      nodeMap.set(n.id, n);
    }
  };

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i].replace(/;\s*$/, '');
    if (/^(?:subgraph|end|classDef|class|style|click)\b/i.test(line)) continue;

    // Support chained arrows: A[a] --> B[b] -->|lbl| C[c]
    const parts = line.split(/\s*(-->|-\.->|==>)\s*(?:\|([^|]+)\|\s*)?/);
    if (parts.length >= 4) {
      let prevNode = parseNodeToken(parts[0]);
      if (prevNode) upsert(prevNode);
      for (let p = 1; p < parts.length; p += 3) {
        const arrow = parts[p];
        const label = parts[p + 1]?.trim();
        const nextRaw = parts[p + 2];
        const nextNode = nextRaw ? parseNodeToken(nextRaw) : null;
        if (nextNode) upsert(nextNode);
        if (prevNode && nextNode) {
          edges.push({
            from: prevNode.id,
            to: nextNode.id,
            label: label || undefined,
            dashed: arrow === '-.->',
          });
        }
        prevNode = nextNode;
      }
    } else {
      const single = parseNodeToken(line);
      if (single) upsert(single);
    }
  }

  const nodes = Array.from(nodeMap.values());
  if (nodes.length === 0) return null;
  return { direction, nodes, edges };
}

/**
 * Zero-dependency, warm-paper inline SVG renderer for live Mermaid flowcharts.
 * Renders directly inside the Live & Final Minutes canvas with a Code toggle.
 */
export function MermaidDiagram({ code }: MermaidDiagramProps) {
  const [showCode, setShowCode] = useState(false);

  const layout = useMemo(() => {
    const parsed = parseMermaidFlow(code);
    if (!parsed) return null;

    // Assign topological layers via BFS from roots
    const inDeg = new Map<string, number>();
    const out = new Map<string, string[]>();
    for (const n of parsed.nodes) {
      inDeg.set(n.id, 0);
      out.set(n.id, []);
    }
    for (const e of parsed.edges) {
      out.get(e.from)?.push(e.to);
      inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
    }

    const layer = new Map<string, number>();
    const queue = parsed.nodes.filter((n) => (inDeg.get(n.id) ?? 0) === 0).map((n) => n.id);
    if (queue.length === 0 && parsed.nodes.length > 0) queue.push(parsed.nodes[0].id);
    for (const id of queue) layer.set(id, 0);

    let head = 0;
    while (head < queue.length) {
      const u = queue[head++];
      const lu = layer.get(u) ?? 0;
      for (const v of out.get(u) ?? []) {
        const nextL = lu + 1;
        if (nextL <= parsed.nodes.length && nextL > (layer.get(v) ?? -1)) {
          layer.set(v, nextL);
          queue.push(v);
        }
      }
    }
    for (const n of parsed.nodes) {
      if (!layer.has(n.id)) layer.set(n.id, 0);
    }

    const columns = new Map<number, ParsedNode[]>();
    for (const n of parsed.nodes) {
      const l = layer.get(n.id) ?? 0;
      if (!columns.has(l)) columns.set(l, []);
      columns.get(l)!.push(n);
    }

    const isLR = parsed.direction === 'LR';
    const nodeW = isLR ? 154 : 204;
    const nodeH = 44;
    const gapX = isLR ? 52 : 34;
    const gapY = isLR ? 24 : 44;
    const pad = 20;

    const sortedLayers = Array.from(columns.keys()).sort((a, b) => a - b);
    const maxPerLayer = Math.max(...sortedLayers.map((l) => columns.get(l)!.length), 1);

    const pos = new Map<string, { x: number; y: number; w: number; h: number }>();
    for (let li = 0; li < sortedLayers.length; li++) {
      const list = columns.get(sortedLayers[li])!;
      for (let idx = 0; idx < list.length; idx++) {
        if (isLR) {
          const totalH = list.length * nodeH + (list.length - 1) * gapY;
          const maxH = maxPerLayer * nodeH + (maxPerLayer - 1) * gapY;
          const x = pad + li * (nodeW + gapX);
          const y = pad + (maxH - totalH) / 2 + idx * (nodeH + gapY);
          pos.set(list[idx].id, { x, y, w: nodeW, h: nodeH });
        } else {
          const totalW = list.length * nodeW + (list.length - 1) * gapX;
          const maxW = maxPerLayer * nodeW + (maxPerLayer - 1) * gapX;
          const x = pad + (maxW - totalW) / 2 + idx * (nodeW + gapX);
          const y = pad + li * (nodeH + gapY);
          pos.set(list[idx].id, { x, y, w: nodeW, h: nodeH });
        }
      }
    }

    const width = isLR
      ? pad * 2 + sortedLayers.length * nodeW + Math.max(0, sortedLayers.length - 1) * gapX
      : pad * 2 + maxPerLayer * nodeW + Math.max(0, maxPerLayer - 1) * gapX;
    const height = isLR
      ? pad * 2 + maxPerLayer * nodeH + Math.max(0, maxPerLayer - 1) * gapY
      : pad * 2 + sortedLayers.length * nodeH + Math.max(0, sortedLayers.length - 1) * gapY;

    return { parsed, pos, width: Math.max(width, 280), height: Math.max(height, 100), isLR };
  }, [code]);

  if (!layout || showCode) {
    return (
      <div className="mermaid-card">
        <div className="mermaid-bar">
          <span className="mermaid-tag">Mermaid 구조도</span>
          {layout && (
            <button type="button" className="txt" onClick={() => setShowCode(false)}>
              다이어그램 보기
            </button>
          )}
        </div>
        <pre className="mermaid-box">
          <code>{code}</code>
        </pre>
      </div>
    );
  }

  const { parsed, pos, width, height, isLR } = layout;

  return (
    <div className="mermaid-card">
      <div className="mermaid-bar">
        <span className="mermaid-tag">실시간 구조도</span>
        <button type="button" className="txt" onClick={() => setShowCode(true)}>
          코드
        </button>
      </div>
      <div className="mermaid-svg-wrap">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          width="100%"
          style={{ maxWidth: Math.min(width, 760), height: 'auto', display: 'block' }}
          role="img"
          aria-label="회의 구조도 다이어그램"
        >
          <defs>
            <marker
              id="sok-arrow"
              viewBox="0 0 10 10"
              refX="8.5"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--accent)" />
            </marker>
          </defs>

          {parsed.edges.map((e, idx) => {
            const a = pos.get(e.from);
            const b = pos.get(e.to);
            if (!a || !b) return null;
            const x1 = isLR ? a.x + a.w : a.x + a.w / 2;
            const y1 = isLR ? a.y + a.h / 2 : a.y + a.h;
            const x2 = isLR ? b.x : b.x + b.w / 2;
            const y2 = isLR ? b.y + b.h / 2 : b.y;
            const mx = (x1 + x2) / 2;
            const my = (y1 + y2) / 2;
            const d = isLR
              ? `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`
              : `M ${x1} ${y1} C ${x1} ${my}, ${x2} ${my}, ${x2} ${y2}`;
            return (
              <g key={`${e.from}-${e.to}-${idx}`}>
                <path
                  d={d}
                  fill="none"
                  stroke="var(--accent)"
                  strokeOpacity="0.65"
                  strokeWidth="1.5"
                  strokeDasharray={e.dashed ? '4 4' : undefined}
                  markerEnd="url(#sok-arrow)"
                />
                {e.label && (
                  <g>
                    <rect
                      x={mx - Math.min(64, e.label.length * 5.5 + 10)}
                      y={my - 10}
                      width={Math.min(128, e.label.length * 11 + 20)}
                      height={19}
                      rx={4}
                      fill="var(--bg)"
                    />
                    <text
                      x={mx}
                      y={my + 3}
                      textAnchor="middle"
                      fontSize="10.5"
                      fill="var(--muted)"
                    >
                      {e.label.length > 14 ? `${e.label.slice(0, 13)}…` : e.label}
                    </text>
                  </g>
                )}
              </g>
            );
          })}

          {parsed.nodes.map((n, idx) => {
            const p = pos.get(n.id);
            if (!p) return null;
            const label = n.label.length > 18 ? `${n.label.slice(0, 17)}…` : n.label;
            const isFirst = idx === 0;
            const rx = n.shape === 'round' ? 20 : 8;
            return (
              <g key={n.id}>
                <rect
                  x={p.x}
                  y={p.y}
                  width={p.w}
                  height={p.h}
                  rx={rx}
                  fill={isFirst ? 'var(--accent-soft)' : 'var(--raised)'}
                  stroke={isFirst ? 'var(--accent)' : 'var(--hair)'}
                  strokeWidth={isFirst ? 1.4 : 1.1}
                />
                <text
                  x={p.x + p.w / 2}
                  y={p.y + p.h / 2 + 4.5}
                  textAnchor="middle"
                  fontSize="12.5"
                  fontWeight={isFirst ? 600 : 500}
                  fill="var(--ink)"
                >
                  {label}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}
