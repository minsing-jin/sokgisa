import type { FlaggedSpan, GlossaryEntry, TranscriptUtterance } from '../types/meeting';

const DECISION_REGEX =
  /(확정|보류|동결|취소|연기|철회|제외|금지|중단|승인|반대|합의|마감|안\s*하|하지\s*않|진행\s*안|불가)/g;

const NUMBER_REGEX =
  /\b\d+(?:[.,]\d+)?\s*(?:억|만|천|원|%|프로|명|건|주|일|개월|시간|시|분|개|배|달러|USD|KRW|GB|TB|ms)?\b/g;

const COMMON_FILLERS: Record<string, true> = {
  어제: true, 오늘: true, 내일: true, 그럼: true, 먼저: true, 이전: true,
  이번: true, 지난: true, 다음: true, 그냥: true, 일단: true, 멀리서: true, 들리는: true,
};
// Korean-English code-switched acronyms or suspicious repeated terms
const ENTITY_REGEX = /\b[A-Z][A-Za-z0-9_-]{1,15}\b/g;

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function applyGlossaryToText(
  text: string,
  entries: GlossaryEntry[],
): { text: string; replacements: number } {
  let result = text;
  let replacements = 0;

  // Apply longer wrong phrases first so partial words don't clobber multi-word fixes
  const sorted = [...entries].sort((a, b) => b.wrong.length - a.wrong.length);
  for (const entry of sorted) {
    if (!entry.wrong.trim() || entry.wrong === entry.right) continue;
    const regex = new RegExp(escapeRegex(entry.wrong), 'gi');
    const matches = result.match(regex);
    if (matches && matches.length > 0) {
      replacements += matches.length;
      result = result.replace(regex, entry.right);
    }
  }

  return { text: result, replacements };
}

export function detectFlaggedSpans(
  text: string,
  confidence: number,
  glossary: GlossaryEntry[] = [],
): FlaggedSpan[] {
  const spans: FlaggedSpan[] = [];
  const occupied = new Array<boolean>(text.length).fill(false);

  const claim = (start: number, end: number, kind: FlaggedSpan['kind']) => {
    if (start < 0 || end <= start || end > text.length) return;
    for (let i = start; i < end; i++) {
      if (occupied[i]) return;
    }
    for (let i = start; i < end; i++) occupied[i] = true;
    spans.push({ start, end, term: text.slice(start, end), kind });
  };

  // 1. Glossary-fixed terms first (so UI can show subtle verified styling)
  for (const entry of glossary) {
    if (!entry.right.trim()) continue;
    const rx = new RegExp(escapeRegex(entry.right), 'gi');
    let m: RegExpExecArray | null;
    while ((m = rx.exec(text)) !== null) {
      claim(m.index, m.index + m[0].length, 'glossary-fixed');
    }
  }

  // 2. Decisions / negations (highest verification priority)
  let match: RegExpExecArray | null;
  DECISION_REGEX.lastIndex = 0;
  while ((match = DECISION_REGEX.exec(text)) !== null) {
    claim(match.index, match.index + match[0].length, 'decision');
  }

  // 3. Numbers / amounts / dates
  NUMBER_REGEX.lastIndex = 0;
  while ((match = NUMBER_REGEX.exec(text)) !== null) {
    claim(match.index, match.index + match[0].length, 'number');
  }

  // 4. Latin acronyms / technical entities
  ENTITY_REGEX.lastIndex = 0;
  while ((match = ENTITY_REGEX.exec(text)) !== null) {
    claim(match.index, match.index + match[0].length, 'entity');
  }

  // 5. Low-confidence acoustic cue: prefer the longest unclaimed non-filler token
  if (confidence < 0.72 && text.trim().length > 0) {
    const words = text.split(/(\s+)/);
    let offset = 0;
    let best: { start: number; end: number; len: number } | null = null;
    for (const token of words) {
      const clean = token.replace(/[.,!?]+$/, '');
      if (clean.length >= 2 && !/^\s+$/.test(token) && !COMMON_FILLERS[clean]) {
        let free = true;
        for (let i = offset; i < offset + clean.length; i++) {
          if (occupied[i]) { free = false; break; }
        }
        if (free && (!best || clean.length > best.len)) {
          best = { start: offset, end: offset + clean.length, len: clean.length };
        }
      }
      offset += token.length;
    }
    if (best) claim(best.start, best.end, 'low-confidence');
  }
  return spans.sort((a, b) => a.start - b.start);
}

export function addOrUpdateGlossaryRule(
  existing: GlossaryEntry[],
  utterances: TranscriptUtterance[],
  wrongRaw: string,
  rightRaw: string,
): {
  glossary: GlossaryEntry[];
  utterances: TranscriptUtterance[];
  retroactiveCount: number;
} {
  const wrong = wrongRaw.trim();
  const right = rightRaw.trim();
  if (!wrong || !right || wrong === right) {
    return { glossary: existing, utterances, retroactiveCount: 0 };
  }

  const withoutDup = existing.filter(
    (e) => e.wrong.toLowerCase() !== wrong.toLowerCase(),
  );

  const newEntry: GlossaryEntry = {
    id: `gl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    wrong,
    right,
    appliedCount: 0,
    createdAt: Date.now(),
  };

  const nextGlossary = [...withoutDup, newEntry];
  let retroactiveCount = 0;

  const nextUtterances = utterances.map((u) => {
    // Re-apply full glossary onto rawText so chained/updated rules stay consistent
    const applied = applyGlossaryToText(u.rawText, nextGlossary);
    // Count how many times THIS specific rule matched in this utterance
    const rx = new RegExp(escapeRegex(wrong), 'gi');
    const hits = u.text.match(rx)?.length ?? 0;
    retroactiveCount += hits;
    return {
      ...u,
      text: applied.text,
      flaggedSpans: detectFlaggedSpans(applied.text, u.confidence, nextGlossary),
    };
  });

  const finalGlossary = nextGlossary.map((e) =>
    e.id === newEntry.id ? { ...e, appliedCount: Math.max(1, retroactiveCount) } : e,
  );

  return {
    glossary: finalGlossary,
    utterances: nextUtterances,
    retroactiveCount,
  };
}

export function buildSttContextPrompt(glossary: GlossaryEntry[]): string {
  const uniqueTerms = Array.from(new Set(glossary.map((g) => g.right.trim()).filter(Boolean)));
  return uniqueTerms.join(', ');
}
