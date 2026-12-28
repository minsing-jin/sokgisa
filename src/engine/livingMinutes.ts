import type {
  GlossaryEntry,
  LedgerItem,
  MinutesBlock,
  MinutesDocument,
  SpeakerCluster,
  TranscriptUtterance,
  VerifyCard,
} from '../types/meeting';
import { formatTime } from '../types/meeting';
import { detectFlaggedSpans } from './glossary';
import { refineSpokenKoreanOffline } from './minutesRefiner';

const DECISION_CUE =
  /(확정|보류|동결|취소|연기|철회|제외|금지|중단|승인|반대|합의|마감|안\s*받|하지\s*않|진행\s*안|불가)/;
const ACTION_CUE =
  /(까지\s*(?:공유|전달|작성|점검|확인|제출|배포)|담당해|담당하기로|확인해서|정리해서\s*공유|보내드리)/;
const NUMBER_CUE = /\b\d+(?:[.,]\d+)?\s*(?:억|만|천|원|%|프로|명|분|주|일|개월|시)/;

export function scoreBlockImpact(text: string, confidence: number): number {
  let score = 0;
  if (DECISION_CUE.test(text)) score += 45;
  if (ACTION_CUE.test(text)) score += 30;
  if (NUMBER_CUE.test(text)) score += 25;
  if (/[A-Z]{2,}/.test(text)) score += 15;
  if (confidence < 0.72) score += 30;
  else if (confidence < 0.82) score += 15;
  return score;
}

/**
 * Enforces Sonnet 5.5's Amber Dot Budget:
 * max ~1 visible amber dot per 2 minutes of meeting duration, ranked by impact.
 * Remaining lower-impact uncertain bullets stay clean on screen and flow to wrap-up.
 */
export function applyAmberDotBudget(
  blocks: MinutesBlock[],
  durationSec: number,
): MinutesBlock[] {
  const maxDots = Math.max(1, Math.floor(Math.max(120, durationSec) / 120));
  const candidates = blocks
    .filter(
      (b) =>
        !b.pruned &&
        b.provenance === 'ai' &&
        (b.confidence < 0.76 || b.impactScore >= 55),
    )
    .sort((a, b) => b.impactScore - a.impactScore)
    .slice(0, maxDots);

  const allowedIds = new Set(candidates.map((c) => c.id));
  return blocks.map((b) => ({
    ...b,
    showAmberDot: allowedIds.has(b.id),
  }));
}

/**
 * Ingests a finalized STT utterance into the Living Minutes Spine without
 * causing token flicker or Moving Target reflows:
 * - If a human-locked `●` fact already exists within ±20s with overlapping words,
 *   dedupe/attach the utterance ID onto it while preserving human wording immutably.
 * - Otherwise append to the active `forming` tail block if same speaker & <= 14s gap;
 *   settle the previous forming block cleanly when speaker/agenda changes or after >= 12s.
 */
export function ingestUtteranceIntoBlocks(params: {
  blocks: MinutesBlock[];
  utterance: TranscriptUtterance;
  currentAgenda: string;
  glossary: GlossaryEntry[];
  durationSec: number;
}): { blocks: MinutesBlock[]; newLedgerItems: LedgerItem[]; settledBlocks: MinutesBlock[] } {
  const { utterance, currentAgenda, glossary, durationSec } = params;
  let blocks = [...params.blocks];
  const newLedgerItems: LedgerItem[] = [];
  const settledBlocks: MinutesBlock[] = [];
  // 1. Dedupe against nearby human-locked facts (±20s window)
  const nearbyHuman = blocks.find(
    (b) =>
      !b.pruned &&
      b.provenance === 'human' &&
      Math.abs(b.timestampSec - utterance.timestampSec) <= 20 &&
      hasLexicalOverlap(b.text, utterance.text),
  );
  if (nearbyHuman) {
    blocks = blocks.map((b) =>
      b.id === nearbyHuman.id
        ? {
            ...b,
            endSec: Math.max(b.endSec, utterance.endSec),
            sourceUtteranceIds: [...b.sourceUtteranceIds, utterance.id],
          }
        : b,
    );
    return { blocks: applyAmberDotBudget(blocks, durationSec), newLedgerItems, settledBlocks };
  }

  // 2. Merge into current forming tail block if same speaker + same agenda + close in time
  const tailIdx = blocks.length - 1;
  const tail = tailIdx >= 0 ? blocks[tailIdx] : undefined;
  const canAppendToTail =
    tail &&
    tail.status === 'forming' &&
    tail.provenance === 'ai' &&
    !tail.pruned &&
    tail.speakerId === utterance.speakerId &&
    tail.agendaTitle === currentAgenda &&
    utterance.timestampSec - tail.timestampSec <= 14 &&
    tail.text.length + utterance.text.length <= 150;

  if (canAppendToTail && tail) {
    const mergedRaw = `${tail.rawText} ${utterance.rawText}`.trim();
    const mergedText = refineSpokenKoreanOffline(mergedRaw, glossary);
    const minConf = Math.min(tail.confidence, utterance.confidence);
    const updated: MinutesBlock = {
      ...tail,
      endSec: utterance.endSec,
      rawText: mergedRaw,
      text: mergedText,
      confidence: minConf,
      impactScore: scoreBlockImpact(mergedText, minConf),
      sourceUtteranceIds: [...tail.sourceUtteranceIds, utterance.id],
      flaggedSpans: detectFlaggedSpans(mergedText, minConf, glossary),
    };
    blocks[tailIdx] = updated;
    maybeExtractLedger(updated, newLedgerItems);
    return { blocks: applyAmberDotBudget(blocks, durationSec), newLedgerItems, settledBlocks };
  }

  // 3. Settle older forming blocks (keep at most 1 forming tail block active)
  blocks = blocks.map((b) => {
    if (b.status !== 'forming') return b;
    const settled: MinutesBlock = { ...b, status: 'settled' };
    settledBlocks.push(settled);
    return settled;
  });

  const refinedText = refineSpokenKoreanOffline(utterance.rawText, glossary);
  const impact = scoreBlockImpact(refinedText, utterance.confidence);
  const newBlock: MinutesBlock = {
    id: `blk-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestampSec: utterance.timestampSec,
    endSec: utterance.endSec,
    speakerId: utterance.speakerId,
    agendaTitle: currentAgenda,
    rawText: utterance.rawText,
    text: refinedText,
    status: 'forming',
    provenance: 'ai',
    confidence: utterance.confidence,
    impactScore: impact,
    showAmberDot: false,
    sourceUtteranceIds: [utterance.id],
    flaggedSpans: detectFlaggedSpans(refinedText, utterance.confidence, glossary),
  };

  blocks.push(newBlock);
  maybeExtractLedger(newBlock, newLedgerItems);
  return { blocks: applyAmberDotBudget(blocks, durationSec), newLedgerItems, settledBlocks };
}

function maybeExtractLedger(block: MinutesBlock, out: LedgerItem[]): void {
  if (block.pruned) return;
  if (DECISION_CUE.test(block.text)) {
    out.push({
      id: `ldg-d-${block.id}`,
      kind: 'decision',
      text: block.text,
      timestampSec: block.timestampSec,
      blockId: block.id,
      speakerId: block.speakerId,
      provenance: block.provenance,
      confirmed: block.provenance !== 'ai',
    });
  } else if (ACTION_CUE.test(block.text)) {
    out.push({
      id: `ldg-a-${block.id}`,
      kind: 'action',
      text: block.text,
      timestampSec: block.timestampSec,
      blockId: block.id,
      speakerId: block.speakerId,
      provenance: block.provenance,
      confirmed: block.provenance !== 'ai',
    });
  }
}

function hasLexicalOverlap(humanText: string, asrText: string): boolean {
  const tokens = humanText
    .split(/[\s.,!?'"]+/)
    .filter((t) => t.length >= 2);
  if (tokens.length === 0) return false;
  let hits = 0;
  for (const tok of tokens) {
    if (asrText.includes(tok)) hits++;
  }
  return hits >= 2 || hits / tokens.length >= 0.4;
}

/**
 * Re-applies glossary rules to all non-human blocks without mutating human-locked ink.
 */
export function applyGlossaryToBlocks(
  blocks: MinutesBlock[],
  glossary: GlossaryEntry[],
): MinutesBlock[] {
  return blocks.map((b) => {
    if (b.provenance === 'human') return b;
    const refined = refineSpokenKoreanOffline(b.rawText, glossary);
    return {
      ...b,
      text: refined,
      flaggedSpans: detectFlaggedSpans(refined, b.confidence, glossary),
    };
  });
}

/**
 * Reassigns speaker cluster for a block AND propagates to all blocks sharing
 * the same unresolved voice cluster (1 key fixes past + future turns!).
 */
export function reassignSpeakerCluster(
  blocks: MinutesBlock[],
  targetBlockId: string,
  newSpeakerId: string,
  propagateCluster: boolean,
): MinutesBlock[] {
  const target = blocks.find((b) => b.id === targetBlockId);
  if (!target) return blocks;
  const oldSpeakerId = target.speakerId;

  return blocks.map((b) => {
    if (b.id === targetBlockId) {
      return { ...b, speakerId: newSpeakerId };
    }
    if (propagateCluster && b.speakerId === oldSpeakerId && b.timestampSec >= target.timestampSec) {
      return { ...b, speakerId: newSpeakerId };
    }
    return b;
  });
}

/**
 * Builds the final MinutesDocument with BOTH chronological spine AND
 * 2nd-projection agenda-grouped view (avoiding any live Moving Target reflow).
 */
export function buildFinalMinutesDocument(params: {
  title: string;
  durationSec: number;
  blocks: MinutesBlock[];
  ledger: LedgerItem[];
  verifyCards: VerifyCard[];
  glossary: GlossaryEntry[];
  speakers: SpeakerCluster[];
}): MinutesDocument {
  const { title, durationSec, glossary, speakers, verifyCards } = params;

  // Apply confirmed/edited verify cards & pending off-screen revisions cleanly
  const cardByBlock = new Map<string, VerifyCard>();
  for (const card of verifyCards) {
    if (card.blockId && (card.status === 'confirmed' || card.status === 'edited')) {
      cardByBlock.set(card.blockId, card);
    }
  }

  const finalBlocks: MinutesBlock[] = params.blocks
    .filter((b) => !b.pruned)
    .map((b) => {
      if (b.provenance === 'human') {
        return { ...b, status: 'settled' };
      }
      const card = cardByBlock.get(b.id);
      if (card) {
        return {
          ...b,
          status: 'settled',
          text: card.finalText,
          provenance: 'verified',
          pendingRevision: undefined,
          revisedOnce: b.revisedOnce || card.status === 'edited',
        };
      }
      if (b.pendingRevision) {
        return {
          ...b,
          status: 'settled',
          text: b.pendingRevision,
          pendingRevision: undefined,
          revisedOnce: true,
        };
      }
      return { ...b, status: 'settled' };
    });

  // Deduplicate ledger items by blockId / text, preferring human > verified > ai
  const decisions: LedgerItem[] = [];
  const actions: LedgerItem[] = [];
  const seen = new Set<string>();

  const pushLedger = (item: LedgerItem) => {
    const key = `${item.kind}:${item.text.trim()}`;
    if (!item.text.trim() || seen.has(key)) return;
    seen.add(key);
    if (item.kind === 'decision') decisions.push(item);
    else actions.push(item);
  };

  // Explicit human / ledger items first
  for (const item of params.ledger) {
    const linkedBlock = item.blockId
      ? finalBlocks.find((b) => b.id === item.blockId)
      : undefined;
    if (item.blockId && !linkedBlock) continue; // pruned
    pushLedger({
      ...item,
      text: linkedBlock && linkedBlock.provenance === 'verified' ? linkedBlock.text : item.text,
      provenance: linkedBlock?.provenance ?? item.provenance,
    });
  }

  // Group into 2nd-projection agenda view
  const agendaOrder: string[] = [];
  const agendaMap = new Map<string, MinutesBlock[]>();
  for (const b of finalBlocks) {
    const key = b.agendaTitle || '주요 논의';
    if (!agendaMap.has(key)) {
      agendaOrder.push(key);
      agendaMap.set(key, []);
    }
    agendaMap.get(key)!.push(b);
  }
  const byAgenda = agendaOrder.map((agendaTitle) => ({
    agendaTitle,
    blocks: agendaMap.get(agendaTitle) ?? [],
  }));

  const verifiedCount = finalBlocks.filter((b) => b.provenance !== 'ai').length;
  const verifiedPercent =
    finalBlocks.length > 0 ? Math.round((verifiedCount / finalBlocks.length) * 100) : 100;

  return {
    title: title.trim() || '회의록',
    dateIso: new Date().toISOString().slice(0, 10),
    durationSec,
    verifiedPercent,
    blocks: finalBlocks,
    decisions,
    actions,
    byAgenda,
    glossary,
    speakers,
  };
}

export function exportLivingMinutesMarkdown(doc: MinutesDocument, groupByAgenda = true): string {
  const speakerMap = new Map(doc.speakers.map((s) => [s.id, s.name]));
  const lines: string[] = [];
  lines.push(`# ${doc.title}`);
  lines.push(`- 날짜: ${doc.dateIso} · 길이: ${formatTime(doc.durationSec)} · 검증률: ${doc.verifiedPercent}%`);
  lines.push('');

  const markOf = (p: MinutesBlock['provenance']) =>
    p === 'human' ? '●' : p === 'verified' ? '◐' : '○';

  if (doc.decisions.length > 0) {
    lines.push('## 결정');
    for (const d of doc.decisions) {
      const who = d.speakerId ? `${speakerMap.get(d.speakerId) ?? ''} · ` : '';
      lines.push(`- ${markOf(d.provenance)} [${formatTime(d.timestampSec)}] ${who}${d.text}`);
    }
    lines.push('');
  }

  if (doc.actions.length > 0) {
    lines.push('## 액션');
    for (const a of doc.actions) {
      const who = a.speakerId ? `${speakerMap.get(a.speakerId) ?? ''} · ` : '';
      lines.push(`- ${markOf(a.provenance)} [${formatTime(a.timestampSec)}] ${who}${a.text}`);
    }
    lines.push('');
  }

  lines.push(groupByAgenda ? '## 안건별 회의록' : '## 시간순 회의록');
  if (groupByAgenda) {
    for (const group of doc.byAgenda) {
      lines.push(`### ${group.agendaTitle}`);
      for (const b of group.blocks) {
        const who = speakerMap.get(b.speakerId) ?? '화자';
        lines.push(`- ${markOf(b.provenance)} [${formatTime(b.timestampSec)}] **${who}** ${b.text}`);
      }
      lines.push('');
    }
  } else {
    for (const b of doc.blocks) {
      const who = speakerMap.get(b.speakerId) ?? '화자';
      lines.push(`- ${markOf(b.provenance)} [${formatTime(b.timestampSec)}] **${who}** ${b.text}`);
    }
    lines.push('');
  }

  if (doc.glossary.length > 0) {
    lines.push('## 용어 교정');
    for (const g of doc.glossary) {
      lines.push(`- ~~${g.wrong}~~ → **${g.right}**`);
    }
    lines.push('');
  }

  return lines.join('\n').trim() + '\n';
}
