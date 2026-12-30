import type {
  AppSettings,
  GlossaryEntry,
  MinutesItemKind,
  SpeakerCluster,
  StructuredMinutesItem,
  TranscriptUtterance,
} from '../types/meeting';
import { formatTime } from '../types/meeting';
import type { ServerProxyCapabilities } from '../services/sttRouter';
import { applyGlossaryToText } from './glossary';
import { refineSpokenKoreanOffline, resolveLlmEndpoint } from './minutesRefiner';

export interface AgenticSyncResult {
  items: StructuredMinutesItem[];
  newGlossaryRules: Array<{ wrong: string; right: string }>;
  mermaid?: string;
  agentNote?: string;
}

export interface SteeringPatchResult {
  items: StructuredMinutesItem[];
  deletedIds: string[];
  newGlossaryRules: Array<{ wrong: string; right: string }>;
  mermaid?: string;
  reply: string;
  affectedItemIds: string[];
}

/**
 * Concurrency-safe merger for Steering patches: applies updates, deletions,
 * and newly steered items onto the LIVE `latestItems` array without dropping
 * new live STT bullets that arrived while the Steering LLM call was in-flight.
 */
export function mergeSteeringPatch(
  latestItems: StructuredMinutesItem[],
  patch: SteeringPatchResult,
): StructuredMinutesItem[] {
  const deleted = new Set(patch.deletedIds);
  const patchedById = new Map(patch.items.map((i) => [i.id, i]));
  const seen = new Set<string>();

  const next: StructuredMinutesItem[] = [];
  for (const cur of latestItems) {
    if (deleted.has(cur.id)) continue;
    seen.add(cur.id);
    const updated = patchedById.get(cur.id);
    next.push(updated ?? cur);
  }
  for (const item of patch.items) {
    if (!seen.has(item.id) && !deleted.has(item.id)) {
      next.push(item);
    }
  }
  return next;
}

const DECISION_CUE = /(확정|보류|동결|취소|연기|합의|승인|반대|결론|금지|안\s*받|중단|폐기)/;
const ACTION_CUE = /(까지\s*(?:공유|전달|작성|점검|확인|제출|배포)|담당|할\s*일|액션|준비하기로)/;

/**
 * Offline deterministic synthesizer fallback so the Live Structured Minutes
 * always populate smoothly even before an LLM key is configured.
 */
export function synthesizeMinutesOffline(params: {
  currentItems: StructuredMinutesItem[];
  newUtterances: TranscriptUtterance[];
  currentAgenda: string;
  speakers: SpeakerCluster[];
  glossary: GlossaryEntry[];
}): StructuredMinutesItem[] {
  const { currentItems, newUtterances, currentAgenda, speakers, glossary } = params;
  if (newUtterances.length === 0) return currentItems;

  const speakerMap = new Map(speakers.map((s) => [s.id, s.name]));
  const items = [...currentItems];
  const nowMs = Date.now();

  for (const u of newUtterances) {
    const spName = speakerMap.get(u.speakerId) ?? '화자';
    const cleaned = refineSpokenKoreanOffline(u.rawText, glossary);
    if (!cleaned) continue;

    const kind: MinutesItemKind = DECISION_CUE.test(cleaned)
      ? 'decision'
      : ACTION_CUE.test(cleaned)
        ? 'action'
        : 'point';

    const last = items[items.length - 1];
    const canMerge =
      last &&
      last.provenance === 'ai' &&
      last.agenda === currentAgenda &&
      last.kind === kind &&
      u.timestampSec - last.timestampSec <= 18 &&
      last.summary.length + cleaned.length <= 130;

    if (canMerge && last) {
      const mergedSpeakers = last.speakers.includes(spName)
        ? last.speakers
        : [...last.speakers, spName];
      items[items.length - 1] = {
        ...last,
        summary: `${last.summary} ${cleaned}`.trim(),
        speakers: mergedSpeakers,
        rawEvidence: `${last.rawEvidence}\n[${formatTime(u.timestampSec)}] ${spName}: ${u.rawText}`.trim(),
        updatedAtMs: nowMs,
      };
    } else {
      items.push({
        id: `mi-${nowMs}-${Math.random().toString(36).slice(2, 6)}`,
        agenda: currentAgenda,
        kind,
        summary: cleaned,
        speakers: [spName],
        timestampSec: u.timestampSec,
        rawEvidence: `[${formatTime(u.timestampSec)}] ${spName}: ${u.rawText}`,
        provenance: 'ai',
        updatedAtMs: nowMs,
      });
    }
  }

  return items;
}

/**
 * Background Proofreader + Live Minutes Synthesizer Agent.
 * Runs right behind the STT stream:
 *  1) Autonomously catches & repairs ASR typos / meaning inversions (zero human effort)
 *  2) Compresses raw spoken turns into clean, agenda-structured minutes bullets
 *  3) Strictly preserves every human-steered (`●`) item immutably!
 */
export async function runProofreaderAndSynthesizerAgent(params: {
  currentItems: StructuredMinutesItem[];
  recentUtterances: TranscriptUtterance[];
  currentAgenda: string;
  speakers: SpeakerCluster[];
  glossary: GlossaryEntry[];
  settings: AppSettings;
  proxy: ServerProxyCapabilities;
  signal?: AbortSignal;
}): Promise<AgenticSyncResult | null> {
  const { endpoint, headers, model } = resolveLlmEndpoint(params.settings, params.proxy);
  if (!endpoint || params.recentUtterances.length === 0) return null;

  const speakerMap = new Map(params.speakers.map((s) => [s.id, s.name]));
  const roster = params.speakers.map((s) => s.name).join(', ');
  const gloss = params.glossary.map((g) => `${g.wrong}→${g.right}`).join(', ');

  const lockedItems = params.currentItems
    .filter((i) => i.provenance === 'human')
    .map((i) => ({ id: i.id, agenda: i.agenda, kind: i.kind, summary: i.summary }));

  const editableTail = params.currentItems
    .filter((i) => i.provenance !== 'human')
    .slice(-5)
    .map((i) => ({
      id: i.id,
      agenda: i.agenda,
      kind: i.kind,
      summary: i.summary,
      timestampSec: i.timestampSec,
    }));

  const rawBatch = params.recentUtterances
    .map(
      (u) =>
        `[${formatTime(u.timestampSec)} / ${u.timestampSec}s] ${speakerMap.get(u.speakerId) ?? 'Speaker'}: ${u.rawText}`,
    )
    .join('\n');

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: params.signal,
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 360,
        reasoning: { effort: 'none' },
        provider: { sort: 'latency' },
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: [
              'You are a real-time multilingual Proofreader & Meeting Minutes Agent.',
              'Your two jobs run continuously behind live STT:',
              '1) PROOFREAD: Quietly fix obvious ASR phonetic typos & meaning inversions from context (e.g. broken Korean/English jargon or phonetic slips) and report them in glossaryFixes.',
              '2) SYNTHESIZE: Compress the NEW_TURNS into 1-3 crisp, executive meeting-minutes bullets (in the SAME language as the meeting). Never output filler chatter.',
              'INVARIANT: NEVER alter, contradict, or delete LOCKED_HUMAN_ITEMS.',
              'Return ONLY valid JSON:',
              '{',
              '  "upsertItems": [{ "id": "existing id to update OR empty for new", "agenda": "agenda name", "kind": "point|decision|action", "summary": "concise minutes bullet", "speakers": ["name"], "timestampSec": 0, "proofreadNote": "optional e.g. 맞으셨어요 → 마주쳤어요" }],',
              '  "glossaryFixes": [{ "wrong": "...", "right": "..." }],',
              '  "agentNote": "optional concise 1-line proofread note in meeting language"',
              '}',
            ].join('\n'),
          },
          {
            role: 'user',
            content: [
              `CURRENT_AGENDA: ${params.currentAgenda}`,
              `ROSTER: ${roster}`,
              `GLOSSARY: ${gloss || '(none)'}`,
              `LOCKED_HUMAN_ITEMS (IMMUTABLE):\n${JSON.stringify(lockedItems)}`,
              `RECENT_AI_ITEMS (can update by id if continuing same point):\n${JSON.stringify(editableTail)}`,
              `NEW_TURNS:\n${rawBatch}`,
            ].join('\n'),
          },
        ],
      }),
    });

    if (!res.ok) return null;
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const content = json.choices?.[0]?.message?.content;
    if (!content) return null;

    const parsed = JSON.parse(content) as {
      upsertItems?: Array<{
        id?: string;
        agenda?: string;
        kind?: MinutesItemKind;
        summary?: string;
        speakers?: string[];
        timestampSec?: number;
        proofreadNote?: string;
      }>;
      glossaryFixes?: Array<{ wrong?: string; right?: string }>;
      agentNote?: string;
    };

    const nowMs = Date.now();
    const nextItems = [...params.currentItems];
    const rawEvidenceBlob = rawBatch;

    for (const u of parsed.upsertItems ?? []) {
      const summary = u.summary?.trim();
      if (!summary) continue;
      const kind: MinutesItemKind =
        u.kind === 'decision' || u.kind === 'action' ? u.kind : 'point';
      const existingIdx = u.id ? nextItems.findIndex((x) => x.id === u.id) : -1;

      if (existingIdx !== -1) {
        if (nextItems[existingIdx].provenance === 'human') continue; // NEVER overwrite locked human ink
        nextItems[existingIdx] = {
          ...nextItems[existingIdx],
          agenda: u.agenda?.trim() || nextItems[existingIdx].agenda,
          kind,
          summary,
          speakers:
            Array.isArray(u.speakers) && u.speakers.length > 0
              ? u.speakers
              : nextItems[existingIdx].speakers,
          rawEvidence: `${nextItems[existingIdx].rawEvidence}\n${rawEvidenceBlob}`.trim(),
          provenance: u.proofreadNote ? 'verified' : nextItems[existingIdx].provenance,
          proofreadNote: u.proofreadNote?.trim() || nextItems[existingIdx].proofreadNote,
          updatedAtMs: nowMs,
        };
      } else {
        const ts =
          typeof u.timestampSec === 'number' && Number.isFinite(u.timestampSec)
            ? u.timestampSec
            : params.recentUtterances[0].timestampSec;
        nextItems.push({
          id: `mi-${nowMs}-${Math.random().toString(36).slice(2, 6)}`,
          agenda: u.agenda?.trim() || params.currentAgenda,
          kind,
          summary,
          speakers: Array.isArray(u.speakers) && u.speakers.length > 0 ? u.speakers : [],
          timestampSec: ts,
          rawEvidence: rawEvidenceBlob,
          provenance: u.proofreadNote ? 'verified' : 'ai',
          proofreadNote: u.proofreadNote?.trim() || undefined,
          updatedAtMs: nowMs,
        });
      }
    }

    const newGlossaryRules = (parsed.glossaryFixes ?? [])
      .filter((g) => g.wrong?.trim() && g.right?.trim() && g.wrong.trim() !== g.right.trim())
      .map((g) => ({ wrong: g.wrong!.trim(), right: g.right!.trim() }));

    return {
      items: nextItems,
      newGlossaryRules,
      agentNote: parsed.agentNote?.trim() || undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Concurrency-safe merger between background Proofreader Agent results and
 * live human Steering edits (Human-Always-Wins invariant):
 * - Any existing item already locked by human (`provenance === 'human'`) or
 *   modified after `agentStartedAtMs` is NEVER overwritten by the background agent.
 * - Any new human item added while the background agent was in-flight is preserved.
 */
export function mergeBackgroundAgentItems(
  latestItems: StructuredMinutesItem[],
  agentProposedItems: StructuredMinutesItem[],
  agentStartedAtMs: number,
): StructuredMinutesItem[] {
  const proposedById = new Map(agentProposedItems.map((i) => [i.id, i]));
  const seenIds = new Set<string>();

  const merged = latestItems.map((cur) => {
    seenIds.add(cur.id);
    const prop = proposedById.get(cur.id);
    if (!prop) return cur;
    if (cur.provenance === 'human' || cur.updatedAtMs > agentStartedAtMs) {
      return cur;
    }
    return prop;
  });

  for (const prop of agentProposedItems) {
    if (!seenIds.has(prop.id)) {
      merged.push(prop);
    }
  }
  return merged;
}
function toKoreanJamo(s: string): string {
  let out = '';
  for (const ch of s) {
    const code = ch.charCodeAt(0);
    if (code >= 0xac00 && code <= 0xd7a3) {
      const n = code - 0xac00;
      const cho = Math.floor(n / 588);
      const jung = Math.floor((n % 588) / 28);
      const jong = n % 28;
      out +=
        String.fromCharCode(0x1100 + cho, 0x1161 + jung) +
        (jong ? String.fromCharCode(0x11a7 + jong) : '');
    } else if (!/\s/.test(ch)) {
      out += ch.toLowerCase();
    }
  }
  return out;
}

function jamoDiceSimilarity(a: string, b: string): number {
  const ja = toKoreanJamo(a);
  const jb = toKoreanJamo(b);
  if (ja.length < 2 || jb.length < 2) return 0;
  const bigrams = (s: string) => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      m.set(g, (m.get(g) ?? 0) + 1);
    }
    return m;
  };
  const ma = bigrams(ja);
  const mb = bigrams(jb);
  let inter = 0;
  for (const [g, ca] of ma) {
    const cb = mb.get(g);
    if (cb) inter += Math.min(ca, cb);
  }
  return (2 * inter) / (ja.length - 1 + jb.length - 1);
}

/**
 * 0ms Local Fast-Path for unambiguous typo corrections (explicit arrow OR high-confidence
 * Korean jamo phonetic match on recent bullets). Avoids network RTT completely!
 */
export function tryLocalTypoPatch(
  trimmed: string,
  currentItems: StructuredMinutesItem[],
  currentMermaid: string | undefined,
  nowMs: number,
  minJamoScore: number,
): SteeringPatchResult | null {
  if (currentItems.length === 0) return null;

  const arrowMatch = trimmed.match(
    /^(.+?)\s*(?:아니고|->|→|=)\s*(.+?)(?:(?:이)?야|에요|예요|임|로\s*고쳐줘|로\s*바꿔줘)?[.!?]?$/,
  );
  if (arrowMatch) {
    const wrong = arrowMatch[1].replace(/^방금\s*/, '').trim();
    const right = arrowMatch[2].trim();
    if (!wrong || !right || wrong === right) return null;
    const tempGlossary: GlossaryEntry[] = [
      { id: 'fast-arrow', wrong, right, appliedCount: 1, createdAt: nowMs },
    ];
    const affected: string[] = [];
    const nextItems = currentItems.map((item) => {
      const applied = applyGlossaryToText(item.summary, tempGlossary);
      if (applied.replacements === 0) return item;
      affected.push(item.id);
      return { ...item, summary: applied.text, provenance: 'human' as const, updatedAtMs: nowMs };
    });
    if (affected.length === 0) return null;
    return {
      items: nextItems,
      newGlossaryRules: [{ wrong, right }],
      deletedIds: [],
      mermaid: currentMermaid,
      reply: `✓ 즉시 수정(0ms): "${wrong} → ${right}" (● 확정 + 용어집 등록)`,
      affectedItemIds: affected,
    };
  }

  const implicitMatch = trimmed.match(
    /^(?:방금\s*)?(.+?)(?:(?:이)?야|에요|예요|임|이야|라고\s*고쳐|로\s*수정|로\s*바꿔|였어|였음|맞아)[.!?]?$/,
  );
  if (!implicitMatch) return null;
  const right = implicitMatch[1].replace(/^['"`]|['"`]$/g, '').trim();
  const rightTokens = right.split(/\s+/).filter(Boolean);
  if (right.length < 2 || rightTokens.length > 6) return null;

  let best = { idx: -1, span: '', score: 0 };
  const startIdx = Math.max(0, currentItems.length - 6);
  for (let idx = currentItems.length - 1; idx >= startIdx; idx--) {
    const tokens = currentItems[idx].summary.split(/\s+/).filter(Boolean);
    const minW = Math.max(1, rightTokens.length - 1);
    const maxW = Math.min(tokens.length, rightTokens.length + 1);
    for (let w = minW; w <= maxW; w++) {
      for (let s = 0; s <= tokens.length - w; s++) {
        const span = tokens.slice(s, s + w).join(' ').replace(/[.,!?]+$/, '');
        if (!span || span === right) continue;
        const score = jamoDiceSimilarity(span, right);
        if (score > best.score) best = { idx, span, score };
      }
    }
  }

  if (best.idx === -1 || best.score < minJamoScore) return null;
  const tempGlossary: GlossaryEntry[] = [
    { id: 'fast-imp', wrong: best.span, right, appliedCount: 1, createdAt: nowMs },
  ];
  const affected: string[] = [];
  const nextItems = currentItems.map((item) => {
    const applied = applyGlossaryToText(item.summary, tempGlossary);
    if (applied.replacements === 0) return item;
    affected.push(item.id);
    return { ...item, summary: applied.text, provenance: 'human' as const, updatedAtMs: nowMs };
  });
  if (affected.length === 0) return null;
  return {
    items: nextItems,
    deletedIds: [],
    newGlossaryRules: [{ wrong: best.span, right }],
    mermaid: currentMermaid,
    reply: `✓ 즉시 자동 매칭(0ms): "${best.span} → ${right}" (● 확정 + 용어집 등록)`,
    affectedItemIds: affected,
  };
}

/**
 * Real-Time Natural-Language Steering Chat Agent.
 * The human NEVER hunts typos word-by-word or memorizes shortcuts — they simply
 * tell the agent what happened or how to fix/fill/structure the minutes:
 *  - Missing distant voice: "멀리서 김팀장이 예산 2억 보류하자고 반대했어"
 *  - Fix typo/context: "방금 높은 볼에 맞으셨어요 아니고 높은 분을 마주쳤어요야"
 *  - Flip decision: "이거 확정 아니고 보류로 바꿔줘"
 *  - Agenda / prune: "지금부터 안건 3분기 일정", "앞 잡담 빼줘"
 *  - Diagramming: "방금 논의한 구조 mermaid로 그려줘"
 */
export async function applySteeringChatInstruction(params: {
  instruction: string;
  currentItems: StructuredMinutesItem[];
  recentUtterances: TranscriptUtterance[];
  currentAgenda: string;
  elapsedSec: number;
  speakers: SpeakerCluster[];
  glossary: GlossaryEntry[];
  currentMermaid?: string;
  settings: AppSettings;
  proxy: ServerProxyCapabilities;
}): Promise<SteeringPatchResult> {
  const { endpoint, headers, model } = resolveLlmEndpoint(params.settings, params.proxy);
  const nowMs = Date.now();
  const trimmed = params.instruction.trim();

  // 0ms Instant Local Fast-Path for unambiguous typo fixes (explicit arrow OR high-confidence jamo match)
  const hasExtraActionCue = /(?:확정|잠가|잠궈|결정|보류|삭제|빼줘|지워|안건|mermaid|머메이드|다이어그램|구조도|그리고)/i.test(trimmed);
  if (!hasExtraActionCue) {
    const instant = tryLocalTypoPatch(trimmed, params.currentItems, params.currentMermaid, nowMs, 0.58);
    if (instant) return instant;
  }

  if (endpoint) {
    const speakerMap = new Map(params.speakers.map((s) => [s.id, s.name]));
    const recentRaw = params.recentUtterances
      .slice(-5)
      .map((u) => `[${formatTime(u.timestampSec)}] ${speakerMap.get(u.speakerId) ?? 'Speaker'}: ${u.rawText}`)
      .join('\n');
    const wantsDiagram = /mermaid|머메이드|다이어그램|구조도|흐름도|아키텍처/i.test(trimmed);

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: wantsDiagram ? 700 : 400,
          reasoning: { effort: 'none' },
          provider: { sort: 'latency' },
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content: [
                'You are an autonomous real-time Meeting Minutes Steering Agent.',
                'The human director just typed a short steering instruction during a live meeting.',
                'Execute it IMMEDIATELY onto CURRENT_MINUTES with surgical precision:',
                '- IMPLICIT TYPO CORRECTION: The user will often give ONLY the correct phrase without quoting the misheard text (e.g. "높은 분을 마주쳤어요야" or "마주쳤어요"). Infer which phonetically/contextually broken span in CURRENT_MINUTES or RECENT_RAW_TRANSCRIPT they are correcting, replace it in the matching bullet, lock that bullet as human-steered, and emit the inferred {wrong, right} pair in glossaryFixes!',
                '- If the user supplies unheard/distant speech or a decision -> ADD or UPDATE a bullet and mark it human-locked.',
                '- If the user asks to remove/prune fluff -> put those item ids in deleteIds.',
                '- If the user asks for an architecture/flow diagram or Mermaid -> generate compact horizontal "flowchart LR" Mermaid code (3-5 concise nodes, <=14 chars each, clean arrow labels, NO ``` fences) in "mermaid".',
                'Reply in the SAME language as the user instruction with a super concise 1-line confirmation (e.g. "✓ 증언 수정 + 용어집 반영").',
                'Return ONLY valid JSON:',
                '{',
                '  "upsertItems": [{ "id": "existing id to edit OR empty for new", "agenda": "...", "kind": "point|decision|action", "summary": "...", "speakers": ["..."], "timestampSec": 0 }],',
                '  "deleteIds": ["id"],',
                '  "glossaryFixes": [{ "wrong": "...", "right": "..." }],',
                '  "mermaid": "optional mermaid graph string or null",',
                '  "reply": "concise 1-line confirmation"',
                '}',
              ].join('\n'),
            },
            {
              role: 'user',
              content: [
                `CURRENT_TIME_SEC: ${Math.floor(params.elapsedSec)}`,
                `CURRENT_AGENDA: ${params.currentAgenda}`,
                `ROSTER: ${params.speakers.map((s) => s.name).join(', ')}`,
                `CURRENT_MINUTES:\n${JSON.stringify(params.currentItems.slice(-14).map((i) => ({ id: i.id, agenda: i.agenda, kind: i.kind, summary: i.summary, speakers: i.speakers, timestampSec: i.timestampSec })))}`,
                `RECENT_RAW_TRANSCRIPT:\n${recentRaw || '(none)'}`,
                `USER_STEERING_INSTRUCTION: ${params.instruction}`,
              ].join('\n'),
            },
          ],
        }),
      });

      if (res.ok) {
        const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
        const content = json.choices?.[0]?.message?.content;
        if (content) {
          const parsed = JSON.parse(content) as {
            upsertItems?: Array<{
              id?: string;
              agenda?: string;
              kind?: MinutesItemKind;
              summary?: string;
              speakers?: string[];
              timestampSec?: number;
            }>;
            deleteIds?: string[];
            glossaryFixes?: Array<{ wrong?: string; right?: string }>;
            mermaid?: string | null;
            reply?: string;
          };

          const deleteSet = new Set(parsed.deleteIds ?? []);
          let nextItems = params.currentItems.filter((i) => !deleteSet.has(i.id));
          const affectedItemIds: string[] = [];

          for (const u of parsed.upsertItems ?? []) {
            const summary = u.summary?.trim();
            if (!summary) continue;
            const kind: MinutesItemKind =
              u.kind === 'decision' || u.kind === 'action' ? u.kind : 'point';
            const idx = u.id ? nextItems.findIndex((x) => x.id === u.id) : -1;

            if (idx !== -1) {
              nextItems[idx] = {
                ...nextItems[idx],
                agenda: u.agenda?.trim() || nextItems[idx].agenda,
                kind,
                summary,
                speakers:
                  Array.isArray(u.speakers) && u.speakers.length > 0
                    ? u.speakers
                    : nextItems[idx].speakers,
                provenance: 'human',
                updatedAtMs: nowMs,
              };
              affectedItemIds.push(nextItems[idx].id);
            } else {
              const newId = `mi-steer-${nowMs}-${Math.random().toString(36).slice(2, 6)}`;
              nextItems.push({
                id: newId,
                agenda: u.agenda?.trim() || params.currentAgenda,
                kind,
                summary,
                speakers: Array.isArray(u.speakers) ? u.speakers : [],
                timestampSec:
                  typeof u.timestampSec === 'number' && Number.isFinite(u.timestampSec)
                    ? u.timestampSec
                    : Math.max(0, Math.floor(params.elapsedSec - 5)),
                rawEvidence: `[Steering] ${params.instruction}`,
                provenance: 'human',
                updatedAtMs: nowMs,
              });
              affectedItemIds.push(newId);
            }
          }

          const newGlossaryRules = (parsed.glossaryFixes ?? [])
            .filter((g) => g.wrong?.trim() && g.right?.trim() && g.wrong.trim() !== g.right.trim())
            .map((g) => ({ wrong: g.wrong!.trim(), right: g.right!.trim() }));

          // Retroactively apply any new glossary rules across all non-human items too
          if (newGlossaryRules.length > 0) {
            const tempGlossary: GlossaryEntry[] = newGlossaryRules.map((r, idx) => ({
              id: `tg-${idx}`,
              wrong: r.wrong,
              right: r.right,
              appliedCount: 1,
              createdAt: nowMs,
            }));
            nextItems = nextItems.map((item) => {
              const applied = applyGlossaryToText(item.summary, tempGlossary);
              if (applied.replacements === 0) return item;
              affectedItemIds.push(item.id);
              return { ...item, summary: applied.text, updatedAtMs: nowMs };
            });
          }

          return {
            items: nextItems,
            deletedIds: Array.from(deleteSet),
            newGlossaryRules,
            mermaid:
              typeof parsed.mermaid === 'string' && parsed.mermaid.trim()
                ? parsed.mermaid.trim()
                : params.currentMermaid,
            reply: parsed.reply?.trim() || '✓ 회의록에 반영했습니다',
            affectedItemIds: Array.from(new Set(affectedItemIds)),
          };
        }
      }
    } catch {
      // Fall through cleanly to offline steering fallback
    }
  }

  // Deterministic offline fallback when no LLM API key is active
  const offlineTypo = tryLocalTypoPatch(trimmed, params.currentItems, params.currentMermaid, nowMs, 0.5);
  if (offlineTypo) return offlineTypo;

  const newId = `mi-steer-${nowMs}`;
  const kind: MinutesItemKind = DECISION_CUE.test(trimmed)
    ? 'decision'
    : ACTION_CUE.test(trimmed)
      ? 'action'
      : 'point';
  const added: StructuredMinutesItem = {
    id: newId,
    agenda: params.currentAgenda,
    kind,
    summary: trimmed,
    speakers: [],
    timestampSec: Math.max(0, Math.floor(params.elapsedSec - 5)),
    rawEvidence: `[Steering] ${trimmed}`,
    provenance: 'human',
    updatedAtMs: nowMs,
  };
  return {
    items: [...params.currentItems, added],
    deletedIds: [],
    newGlossaryRules: [],
    mermaid: params.currentMermaid,
    reply: `✓ ${kind === 'decision' ? '결정' : kind === 'action' ? '할 일' : '핵심 요점'}으로 확정 반영 (●)`,
    affectedItemIds: [newId],
  };
}

export function exportStructuredMinutesMarkdown(params: {
  title: string;
  dateIso: string;
  durationSec: number;
  items: StructuredMinutesItem[];
  mermaid?: string;
  glossary: GlossaryEntry[];
}): string {
  const { title, dateIso, durationSec, items, mermaid, glossary } = params;
  const verifiedCount = items.filter((i) => i.provenance !== 'ai').length;
  const pct = items.length > 0 ? Math.round((verifiedCount / items.length) * 100) : 100;
  const mark = (p: StructuredMinutesItem['provenance']) =>
    p === 'human' ? '●' : p === 'verified' ? '◐' : '○';

  const lines: string[] = [];
  lines.push(`# ${title || '회의록'}`);
  lines.push(`- 날짜: ${dateIso} · 길이: ${formatTime(durationSec)} · 검수/조향 반영: ${pct}%`);
  lines.push('');

  const decisions = items.filter((i) => i.kind === 'decision');
  const actions = items.filter((i) => i.kind === 'action');

  if (decisions.length > 0) {
    lines.push('## 핵심 결정');
    for (const d of decisions) {
      const who = d.speakers.length > 0 ? ` (${d.speakers.join(' · ')})` : '';
      lines.push(`- ${mark(d.provenance)} [${formatTime(d.timestampSec)}] ${d.summary}${who}`);
    }
    lines.push('');
  }

  if (actions.length > 0) {
    lines.push('## 할 일 (Action Items)');
    for (const a of actions) {
      const who = a.speakers.length > 0 ? ` (${a.speakers.join(' · ')})` : '';
      lines.push(`- ${mark(a.provenance)} [${formatTime(a.timestampSec)}] ${a.summary}${who}`);
    }
    lines.push('');
  }

  // Group all items by agenda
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

  if (agendaOrder.length > 0) {
    lines.push('## 안건별 정리');
    for (const ag of agendaOrder) {
      lines.push(`### ${ag}`);
      for (const item of byAgenda.get(ag) ?? []) {
        const who = item.speakers.length > 0 ? ` **${item.speakers.join('·')}**` : '';
        lines.push(`- ${mark(item.provenance)} [${formatTime(item.timestampSec)}]${who} ${item.summary}`);
      }
      lines.push('');
    }
  }

  if (mermaid) {
    lines.push('## 구조도');
    lines.push('```mermaid');
    lines.push(mermaid);
    lines.push('```');
    lines.push('');
  }

  if (glossary.length > 0) {
    lines.push('## 자동/조향 용어 교정');
    for (const g of glossary) {
      lines.push(`- ~~${g.wrong}~~ → **${g.right}**`);
    }
    lines.push('');
  }

  return lines.join('\n').trim() + '\n';
}
