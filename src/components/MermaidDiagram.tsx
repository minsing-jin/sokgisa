import { useId, useMemo, useState } from 'react';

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
    .split(/[\r\n;]+/)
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
    const parts = line.split(/\s*(-{2,}>|-\.->|={2,}>)\s*(?:\|([^|]+)\|\s*)?/);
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

const NODE_FONT = 13;
const EDGE_FONT = 11;
const PAD = 20;
const DETOUR_ROOM = 40;
/** Below this scale labels stop being readable, so the wrapper scrolls instead of shrinking further. */
const MIN_SCALE = 0.68;

/** Estimated advance width: CJK glyphs are near full-em, Latin/digits a little over half. */
function textWidth(text: string, fontSize: number): number {
  let em = 0;
  for (const ch of text) em += ch >= '\u1100' ? 0.92 : 0.58;
  return em * fontSize;
}

/** Wraps to at most two lines, breaking inside a word only when it cannot fit alone. */
function wrapLabel(label: string, maxWidth: number, fontSize: number): string[] {
  const lines: string[] = [];
  let cur = '';
  for (const word of label.replace(/<br\s*\/?>/gi, ' ').split(/\s+/)) {
    const joined = cur ? `${cur} ${word}` : word;
    if (textWidth(joined, fontSize) <= maxWidth) {
      cur = joined;
      continue;
    }
    if (cur) lines.push(cur);
    cur = '';
    for (const ch of word) {
      if (cur && textWidth(cur + ch, fontSize) > maxWidth) {
        lines.push(cur);
        cur = '';
      }
      cur += ch;
    }
  }
  if (cur) lines.push(cur);
  if (lines.length <= 2) return lines;

  let second = lines[1];
  while (second && textWidth(`${second}…`, fontSize) > maxWidth) second = second.slice(0, -1);
  return [lines[0], `${second}…`];
}

function widestLine(lines: string[], fontSize: number): number {
  return Math.max(0, ...lines.map((l) => textWidth(l, fontSize)));
}

/** Longest-path layering. Edges that close a cycle are returned separately so they never distort it. */
function assignLayers(flow: ParsedFlow) {
  const outgoing = new Map<string, ParsedEdge[]>(flow.nodes.map((n) => [n.id, []]));
  for (const e of flow.edges) outgoing.get(e.from)?.push(e);

  const backEdges = new Set<ParsedEdge>();
  const state = new Map<string, 'open' | 'done'>();
  const topo: string[] = [];
  const visit = (id: string) => {
    state.set(id, 'open');
    for (const e of outgoing.get(id) ?? []) {
      const seen = state.get(e.to);
      if (seen === 'open') backEdges.add(e);
      else if (!seen) visit(e.to);
    }
    state.set(id, 'done');
    topo.push(id);
  };
  for (const n of flow.nodes) if (!state.has(n.id)) visit(n.id);
  topo.reverse();

  const layer = new Map<string, number>(flow.nodes.map((n) => [n.id, 0]));
  for (const id of topo) {
    for (const e of outgoing.get(id) ?? []) {
      if (backEdges.has(e)) continue;
      layer.set(e.to, Math.max(layer.get(e.to) ?? 0, (layer.get(id) ?? 0) + 1));
    }
  }
  return { layer, backEdges, outgoing };
}

function layoutFlow(flow: ParsedFlow) {
  const { layer, backEdges, outgoing } = assignLayers(flow);
  const isLR = flow.direction === 'LR';
  // Edges that go backwards or skip a layer would run behind other nodes on a direct path
  const detours = new Set(
    flow.edges.filter(
      (e) => backEdges.has(e) || (layer.get(e.to) ?? 0) - (layer.get(e.from) ?? 0) > 1,
    ),
  );

  const nodeLines = new Map(
    flow.nodes.map((n) => [n.id, wrapLabel(n.label, isLR ? 108 : 168, NODE_FONT)]),
  );
  const allLines = Array.from(nodeLines.values());
  const nodeW = Math.max(112, ...allLines.map((l) => widestLine(l, NODE_FONT) + 32));
  const nodeH = allLines.some((l) => l.length > 1) ? 60 : 46;

  const edgeLines = flow.edges.map((e) => (e.label ? wrapLabel(e.label, 76, EDGE_FONT) : []));
  const widestEdgeLabel = Math.max(0, ...edgeLines.map((l) => widestLine(l, EDGE_FONT)));

  // Gap along the flow leaves room for edge labels; gap across it separates siblings
  const flowGap = isLR ? Math.max(56, widestEdgeLabel > 0 ? widestEdgeLabel + 44 : 0) : 60;
  const crossGap = isLR ? 20 : 28;
  const flowSize = isLR ? nodeW : nodeH;
  const crossSize = isLR ? nodeH : nodeW;

  const columns: ParsedNode[][] = [];
  for (const n of flow.nodes) (columns[layer.get(n.id) ?? 0] ??= []).push(n);
  const spanOf = (count: number, size: number, gap: number) => count * size + (count - 1) * gap;
  const crossTotal = spanOf(Math.max(...columns.map((c) => c.length)), crossSize, crossGap);
  const flowTotal = spanOf(columns.length, flowSize, flowGap);

  const pos = new Map<string, { x: number; y: number }>();
  columns.forEach((column, li) => {
    const offset = (crossTotal - spanOf(column.length, crossSize, crossGap)) / 2;
    column.forEach((n, idx) => {
      const along = PAD + li * (flowSize + flowGap);
      const across = PAD + offset + idx * (crossSize + crossGap);
      pos.set(n.id, isLR ? { x: along, y: across } : { x: across, y: along });
    });
  });

  const nodes = flow.nodes.map((n, idx) => ({
    ...n,
    ...pos.get(n.id)!,
    lines: nodeLines.get(n.id)!,
    isRoot: layer.get(n.id) === 0 && (idx === 0 || outgoing.get(n.id)!.length > 0),
  }));

  const edges = flow.edges.map((e, idx) => {
    const a = pos.get(e.from)!;
    const b = pos.get(e.to)!;
    const acx = a.x + nodeW / 2;
    const acy = a.y + nodeH / 2;
    const bcx = b.x + nodeW / 2;
    const bcy = b.y + nodeH / 2;
    const mx = (acx + bcx) / 2;
    const my = (acy + bcy) / 2;
    const lines = edgeLines[idx];
    const base = {
      dashed: e.dashed,
      lines,
      labelW: widestLine(lines, EDGE_FONT) + 16,
      labelH: lines.length * 14 + 6,
    };

    if (detours.has(e)) {
      // Loop around the outside of the diagram instead of cutting through the nodes
      const rail = PAD + crossTotal + DETOUR_ROOM;
      return isLR
        ? {
            ...base,
            d: `M ${acx + 14} ${a.y + nodeH} C ${acx + 14} ${rail}, ${bcx - 14} ${rail}, ${bcx - 14} ${b.y + nodeH}`,
            lx: mx,
            ly: 0.25 * (my + nodeH / 2) + 0.75 * rail,
          }
        : {
            ...base,
            d: `M ${a.x + nodeW} ${acy + 10} C ${rail} ${acy + 10}, ${rail} ${bcy - 10}, ${b.x + nodeW} ${bcy - 10}`,
            lx: 0.25 * (mx + nodeW / 2) + 0.75 * rail,
            ly: my,
          };
    }

    return isLR
      ? {
          ...base,
          d: `M ${a.x + nodeW} ${acy} C ${mx} ${acy}, ${mx} ${bcy}, ${b.x} ${bcy}`,
          lx: mx,
          ly: my,
        }
      : {
          ...base,
          d: `M ${acx} ${a.y + nodeH} C ${acx} ${my}, ${bcx} ${my}, ${bcx} ${b.y}`,
          lx: mx,
          ly: my,
        };
  });

  const loopRoom = detours.size > 0 ? DETOUR_ROOM + (isLR ? 0 : widestEdgeLabel / 2) : 0;
  const crossExtent = PAD * 2 + crossTotal + loopRoom;
  const flowExtent = PAD * 2 + flowTotal;
  return {
    nodes,
    edges,
    nodeW,
    nodeH,
    width: isLR ? flowExtent : crossExtent,
    height: isLR ? crossExtent : flowExtent,
  };
}

/** Baseline of the first line so a 1-2 line block is optically centred on `cy`. */
function firstBaseline(cy: number, lineCount: number, lineHeight: number, fontSize: number): number {
  return cy - ((lineCount - 1) * lineHeight) / 2 + fontSize * 0.35;
}

/**
 * Zero-dependency inline SVG renderer for live Mermaid flowcharts.
 * Renders directly inside the Live & Final Minutes canvas with a Code toggle.
 */
export function MermaidDiagram({ code }: MermaidDiagramProps) {
  const [showCode, setShowCode] = useState(false);
  // Live and final views stay mounted together, so <defs> ids must be unique per instance
  const uid = useId().replace(/[^\w-]/g, '');
  const arrowId = `sok-arrow-${uid}`;
  const shadowId = `sok-shadow-${uid}`;

  const layout = useMemo(() => {
    const parsed = parseMermaidFlow(code);
    return parsed && layoutFlow(parsed);
  }, [code]);

  return (
    <div className="mermaid-card">
      <div className="mermaid-bar">
        <span className="mermaid-tag">실시간 구조도</span>
        {layout && (
          <button
            type="button"
            className="txt mermaid-toggle"
            onClick={() => setShowCode(!showCode)}
          >
            {showCode ? '다이어그램 보기' : '코드'}
          </button>
        )}
      </div>

      {!layout || showCode ? (
        <pre className="mermaid-box">
          <code>{code}</code>
        </pre>
      ) : (
        <div className="mermaid-svg-wrap">
          <svg
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            width="100%"
            style={{
              minWidth: layout.width * MIN_SCALE,
              maxWidth: layout.width,
              height: 'auto',
              display: 'block',
              margin: '0 auto',
              fontFamily: 'var(--font-ui)',
            }}
            role="img"
            aria-label="회의 구조도 다이어그램"
          >
            <defs>
              <marker
                id={arrowId}
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M 1 1.5 L 9 5 L 1 8.5 L 3 5 z" fill="var(--accent)" />
              </marker>
              <filter id={shadowId} x="-15%" y="-25%" width="130%" height="170%">
                <feDropShadow
                  dx="0"
                  dy="2"
                  stdDeviation="3"
                  floodColor="#0F172A"
                  floodOpacity="0.09"
                />
              </filter>
            </defs>

            {layout.edges.map((e, idx) => (
              <path
                key={idx}
                d={e.d}
                fill="none"
                stroke="var(--accent)"
                strokeOpacity="0.6"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeDasharray={e.dashed ? '4 5' : undefined}
                markerEnd={`url(#${arrowId})`}
              />
            ))}

            {layout.nodes.map((n) => {
              const { nodeW: w, nodeH: h } = layout;
              const skin = {
                fill: n.isRoot ? 'var(--accent-tint)' : 'var(--raised)',
                stroke: n.isRoot ? 'var(--accent)' : 'var(--hair-strong)',
                strokeWidth: n.isRoot ? 1.5 : 1,
                filter: `url(#${shadowId})`,
              };
              const baseline = firstBaseline(n.y + h / 2, n.lines.length, 17, NODE_FONT);
              return (
                <g key={n.id}>
                  <title>{n.label}</title>
                  {n.shape === 'diamond' ? (
                    <polygon
                      points={`${n.x + 12},${n.y} ${n.x + w - 12},${n.y} ${n.x + w},${n.y + h / 2} ${n.x + w - 12},${n.y + h} ${n.x + 12},${n.y + h} ${n.x},${n.y + h / 2}`}
                      strokeLinejoin="round"
                      {...skin}
                    />
                  ) : (
                    <rect
                      x={n.x}
                      y={n.y}
                      width={w}
                      height={h}
                      rx={n.shape === 'round' ? h / 2 : 10}
                      {...skin}
                    />
                  )}
                  <text
                    textAnchor="middle"
                    fontSize={NODE_FONT}
                    fontWeight={n.isRoot ? 650 : 550}
                    fill={n.isRoot ? 'var(--accent-strong)' : 'var(--ink)'}
                  >
                    {n.lines.map((line, i) => (
                      <tspan key={i} x={n.x + w / 2} y={baseline + i * 17}>
                        {line}
                      </tspan>
                    ))}
                  </text>
                </g>
              );
            })}

            {layout.edges.map((e, idx) => {
              if (e.lines.length === 0) return null;
              const baseline = firstBaseline(e.ly, e.lines.length, 14, EDGE_FONT);
              return (
                <g key={idx}>
                  <rect
                    x={e.lx - e.labelW / 2}
                    y={e.ly - e.labelH / 2}
                    width={e.labelW}
                    height={e.labelH}
                    rx={Math.min(10, e.labelH / 2)}
                    fill="var(--raised)"
                    stroke="var(--hair)"
                  />
                  <text textAnchor="middle" fontSize={EDGE_FONT} fontWeight={500} fill="var(--muted)">
                    {e.lines.map((line, i) => (
                      <tspan key={i} x={e.lx} y={baseline + i * 14}>
                        {line}
                      </tspan>
                    ))}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      )}
    </div>
  );
}
