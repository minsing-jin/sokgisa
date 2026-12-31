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
import {
  llmJsonRequestBody,
  parseLlmJson,
  refineSpokenKoreanOffline,
  resolveLlmEndpoint,
} from './minutesRefiner';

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
  /** Caller applies these to the roster and every item's `speakers[]` together; `items` still carry old names. */
  speakerRenames?: Array<{ from: string; to: string }>;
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
  const affected = new Set(patch.affectedItemIds);
  const patchedById = new Map(patch.items.map((i) => [i.id, i]));
  const seen = new Set<string>();

  const next: StructuredMinutesItem[] = [];
  for (const cur of latestItems) {
    if (deleted.has(cur.id)) continue;
    seen.add(cur.id);
    const updated = patchedById.get(cur.id);
    // Untouched snapshot copies must not revert live speech merged into a bullet mid-flight
    const usePatch = updated && (affected.has(cur.id) || updated.updatedAtMs >= cur.updatedAtMs);
    next.push(usePatch ? updated : cur);
  }
  for (const item of patch.items) {
    if (!seen.has(item.id) && !deleted.has(item.id)) {
      next.push(item);
    }
  }
  return next;
}

const DECISION_CUE = /(확정|보류|동결|취소|연기|합의|승인|반대|결론|금지|중단|폐기)/;
const ACTION_CUE = /(까지\s*(?:공유|전달|작성|점검|확인|제출|배포)|담당|할\s*일|액션|준비하기로)/;

const MERGE_WINDOW_SEC = 18;
const SHORT_TURN_CHARS = 48;
const DUPLICATE_SIMILARITY = 0.85;

const FILLER_TOKENS = new Set([
  '네', '네네', '예', '예예', '응', '음', '어', '아', '그', '저', '뭐', '그냥', '이제', '뭔가',
  '일단', '혹시', '근데', '그래서', '그리고', '그러니까', 'um', 'uh', 'ah', 'er', 'hmm',
]);

function isFillerTurn(text: string): boolean {
  return text
    .toLowerCase()
    .split(/[\s\p{P}\p{S}]+/u)
    .filter(Boolean)
    .every((token) => FILLER_TOKENS.has(token));
}

function mergeEvidence(a: string, b: string): string {
  return Array.from(new Set(`${a}\n${b}`.split('\n').filter(Boolean))).join('\n');
}

/** Drops whitespace and punctuation, but keeps separators inside numbers (1.5 ≠ 15). */
function normalizeSummary(summary: string): string {
  return summary.toLowerCase().replace(/(?<!\d)\p{P}|\p{P}(?!\d)|\s/gu, '');
}

const FACT_TOKENS =
  /\d+(?:[.,]\d+)*|확정|보류|동결|취소|연기|합의|승인|반대|찬성|금지|중단|폐기|안|않|못|없|아니/g;

/** Near-identical wording with different numbers or polarity is a different fact, not a duplicate. */
function isDuplicateSummary(a: string, b: string): boolean {
  const na = normalizeSummary(a);
  const nb = normalizeSummary(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const factsOf = (s: string) => (s.match(FACT_TOKENS) ?? []).join('|');
  return factsOf(a) === factsOf(b) && jamoDiceSimilarity(na, nb) >= DUPLICATE_SIMILARITY;
}

/**
 * Collapses adjacent non-human duplicates within an agenda into the earlier
 * bullet's id/timestamp, keeping the richer wording. Items in `keepIds` are
 * never folded away.
 */
function collapseDuplicateItems(
  items: StructuredMinutesItem[],
  keepIds?: ReadonlySet<string>,
): StructuredMinutesItem[] {
  const out: StructuredMinutesItem[] = [];
  for (const item of items) {
    const prev = out[out.length - 1];
    if (
      !prev ||
      prev.provenance === 'human' ||
      item.provenance === 'human' ||
      prev.agenda !== item.agenda ||
      keepIds?.has(item.id) ||
      !isDuplicateSummary(prev.summary, item.summary)
    ) {
      out.push(item);
      continue;
    }
    const lengthGain = normalizeSummary(item.summary).length - normalizeSummary(prev.summary).length;
    const itemIsRicher =
      lengthGain > 0 ||
      (lengthGain === 0 && item.provenance === 'verified' && prev.provenance !== 'verified');
    const richer = itemIsRicher ? item : prev;
    const other = itemIsRicher ? prev : item;
    out[out.length - 1] = {
      ...richer,
      id: prev.id,
      timestampSec: Math.min(prev.timestampSec, item.timestampSec),
      kind: richer.kind === 'point' ? other.kind : richer.kind,
      speakers: Array.from(new Set([...prev.speakers, ...item.speakers])),
      rawEvidence: mergeEvidence(prev.rawEvidence, item.rawEvidence),
      proofreadNote: richer.proofreadNote ?? other.proofreadNote,
      updatedAtMs: Math.max(prev.updatedAtMs, item.updatedAtMs),
    };
  }
  return out;
}

const SPEAKER_REF =
  '(?:(?:화자|스피커|speaker)\\s*(\\d{1,2})(?:\\s*번)?|(\\d{1,2})\\s*번(?:\\s*(?:화자|스피커))?)';

/** Resolves a current display name, or a positional label ("화자 1", "1번") even after renaming. */
export function resolveSpeakerByLabel(
  label: string,
  speakers: SpeakerCluster[],
): SpeakerCluster | undefined {
  const normalize = (s: string) => s.replace(/\s+/g, '').toLowerCase();
  const wanted = normalize(label);
  const byName = speakers.find((s) => normalize(s.name) === wanted);
  if (byName) return byName;
  const ref = label.trim().match(new RegExp(`^${SPEAKER_REF}$`, 'i'));
  if (!ref) return undefined;
  const key = Number(ref[1] ?? ref[2]);
  return speakers.find((s) => s.key === key);
}

/** Rewrites `speakers[]` on past items; `speakersBefore` is the roster prior to renaming. */
export function renameItemSpeakers(
  items: StructuredMinutesItem[],
  speakersBefore: SpeakerCluster[],
  nameById: ReadonlyMap<string, string>,
): StructuredMinutesItem[] {
  const labels = new Map<string, string>();
  for (const sp of speakersBefore) {
    const next = nameById.get(sp.id);
    if (!next || next === sp.name) continue;
    // Items store names only, so a name shared with another cluster cannot be attributed safely
    const ambiguous = speakersBefore.some(
      (o) => o.id !== sp.id && o.name === sp.name && nameById.get(o.id) !== next,
    );
    if (!ambiguous) labels.set(sp.name, next);
  }
  if (labels.size === 0) return items;
  return items.map((item) =>
    item.speakers.some((s) => labels.has(s))
      ? { ...item, speakers: Array.from(new Set(item.speakers.map((s) => labels.get(s) ?? s))) }
      : item,
  );
}

const NOT_A_NAME =
  /누구|무엇|뭐|어디|왜|맞|틀|아니|같은|동일|찬성|동의|의견|(?:질문|발언|답변)(?!자)|안건|삭제|제외|빼|지워|추가|중요|잡담|필요|사람|말|할\s*일|[했었았였겠됐갔왔있없않]|(?:함|됨|해|임|요|니다|한다|된다)$/;

function parseRenameTarget(segment: string, hasNext: boolean): string | null {
  const body = segment
    .replace(/[\s,.!?~;/·]+$/, '')
    .replace(/[\s,]*그리고$/, '');
  const particle = body.match(/^(?:의?\s*이름)?(은|는|이|가|을|를)\s+(.+)$/);
  const symbol = particle ? null : body.match(/^\s*(?:=|:|->|→)\s*(.+)$/);
  const bare = particle || symbol ? null : body.match(/^\s+(.+)$/);
  const rest = particle?.[2] ?? symbol?.[1] ?? bare?.[1];
  if (!rest) return null;

  const change =
    rest.match(/^(.+?)(?:(이)?라고|으로|로)\s*(?:바꿔|바꾸|변경|수정|고쳐|불러|표시|등록|설정|지정|해)[가-힣\s]*$/);
  const copula = change
    ? null
    : (rest.match(/^(.+?)(이)?(?:야|에요|예요)$/) ??
      rest.match(/^(.+?)(이)다$/) ??
      rest.match(/^(.+?)입니다$/) ??
      (hasNext ? rest.match(/^(.+?)(이)?고$/) : null));

  // "화자 1이 …" needs a copula and "화자 1(을) …" a change verb; otherwise it is ordinary speech
  if ((particle?.[1] === '이' || particle?.[1] === '가') && !copula) return null;
  if ((bare || particle?.[1] === '을' || particle?.[1] === '를') && !change) return null;

  const stripped = change ?? copula;
  let name = stripped ? stripped[1] : rest;
  // The copula "이" only follows a final consonant; after a vowel it belongs to the name ("아이야")
  if (stripped?.[2]) {
    const code = name.charCodeAt(name.length - 1) - 0xac00;
    if (code >= 0 && code <= 11171 && code % 28 === 0) name += '이';
  }
  name = name.replace(/^['"“”‘’]|['"“”‘’]$/g, '').trim();

  if (!/^\p{L}[\p{L}\p{N} ._()-]{0,15}$/u.test(name) || name.split(/\s+/).length > 2) return null;
  if (NOT_A_NAME.test(name) || DECISION_CUE.test(name)) return null;
  return name;
}

/**
 * 0ms parser for pure speaker-identification instructions ("화자 1은 국회의원, 화자 2는 하니야").
 * Returns null unless the ENTIRE instruction is a rename, so mixed requests reach the LLM.
 */
export function parseSpeakerRenames(
  instruction: string,
  speakers: SpeakerCluster[],
): Array<{ from: string; to: string }> | null {
  const text = instruction.trim();
  const refs = Array.from(text.matchAll(new RegExp(SPEAKER_REF, 'gi')));
  if (refs.length === 0 || refs[0].index !== 0) return null;

  const renames: Array<{ from: string; to: string }> = [];
  for (let i = 0; i < refs.length; i++) {
    const from = `화자 ${Number(refs[i][1] ?? refs[i][2])}`;
    if (!resolveSpeakerByLabel(from, speakers)) return null;
    const hasNext = i + 1 < refs.length;
    const segment = text.slice(
      refs[i].index + refs[i][0].length,
      hasNext ? refs[i + 1].index : undefined,
    );
    const to = parseRenameTarget(segment, hasNext);
    if (!to) return null;
    renames.push({ from, to });
  }
  return renames;
}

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
    if (!cleaned || isFillerTurn(cleaned)) continue;

    const kind: MinutesItemKind = DECISION_CUE.test(cleaned)
      ? 'decision'
      : ACTION_CUE.test(cleaned)
        ? 'action'
        : 'point';

    const last = items[items.length - 1];
    // Only fold a turn into the previous bullet when it is the same single speaker
    const sameSpeaker = last && last.speakers.length === 1 && last.speakers[0] === spName;
    const canMerge =
      last &&
      sameSpeaker &&
      last.provenance === 'ai' && // proofread or human bullets are final; new speech starts a fresh draft
      last.agenda === currentAgenda &&
      last.kind === kind &&
      u.timestampSec - last.timestampSec <= MERGE_WINDOW_SEC &&
      (last.summary.length < SHORT_TURN_CHARS ||
        cleaned.length < SHORT_TURN_CHARS ||
        last.summary.length + cleaned.length <= 130);

    if (canMerge && last) {
      const mergedSpeakers = last.speakers.includes(spName)
        ? last.speakers
        : [...last.speakers, spName];
      items[items.length - 1] = {
        ...last,
        summary: `${last.summary} ${cleaned}`.trim(),
        speakers: mergedSpeakers,
        rawEvidence: `${last.rawEvidence}\n[${formatTime(u.timestampSec)}] ${spName}: ${u.rawText}`.trim(),
        provenance: 'ai', // appended speech has not been proofread yet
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
  includeDiagram?: boolean;
  currentMermaid?: string;
}): Promise<AgenticSyncResult | null> {
  const llm = resolveLlmEndpoint(params.settings, params.proxy);
  const { endpoint, headers } = llm;
  if (!endpoint || params.recentUtterances.every((u) => isFillerTurn(u.rawText))) return null;
  const wantsDiagram = Boolean(params.includeDiagram) && params.currentItems.length >= 3;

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
  // Same line format as synthesizeMinutesOffline so evidence merging drops repeats
  const evidenceBatch = params.recentUtterances
    .map((u) => `[${formatTime(u.timestampSec)}] ${speakerMap.get(u.speakerId) ?? '화자'}: ${u.rawText}`)
    .join('\n');

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal: params.signal,
      body: llmJsonRequestBody(llm, {
        temperature: 0,
        max_tokens: wantsDiagram ? 700 : 360,
        messages: [
          {
            role: 'system',
            content: [
              'You are a real-time multilingual Proofreader & Meeting Minutes Agent.',
              'Your two jobs run continuously behind live STT:',
              '1) PROOFREAD: Quietly fix obvious ASR phonetic typos & meaning inversions from context (e.g. broken Korean/English jargon or phonetic slips) and report them in glossaryFixes.',
              '2) SYNTHESIZE: Compress the NEW_TURNS into at most 1-3 crisp, executive meeting-minutes bullets (in the SAME language as the meeting). Write the content itself as a statement ("참고인: 데뷔 초반부터 높은 분을 여러 번 마주쳤으나 인사를 받지 못함"), never narration about the conversation ("화자 2가 질문 시작", "발언을 이어감", "동의하며 확인함"). Use ROSTER names, never generic labels like "화자 1" when a name exists. Never output filler or meta-commentary such as "additional questioning in progress".',
              'proofreadNote is ONLY for an ASR word fix in "wrong → right" form; do not use it for speaker or style changes.',
              'MERGE FIRST: RECENT_AI_ITEMS usually already contains rough drafts of these same NEW_TURNS. When a turn continues, repeats, or completes the topic of a RECENT_AI_ITEMS entry, return that entry with its EXISTING "id" and one consolidated summary. Use an empty id ONLY for a genuinely new topic.',
              'NEVER emit two items with the same or near-identical summary, and NEVER restate an existing item as a new one. If the turns add nothing, return an empty upsertItems array.',
              'Use CURRENT_AGENDA verbatim as "agenda" for new items.',
              ...(wantsDiagram
                ? [
                    '3) DIAGRAM: If the meeting flow evolved beyond CURRENT_DIAGRAM (or none exists), return a refreshed compact horizontal "flowchart LR" (3-5 concise nodes, <=14 chars each, clean arrow labels, NO ``` fences) in "mermaid", keeping still-valid nodes. Otherwise return null.',
                  ]
                : []),
              'INVARIANT: NEVER alter, contradict, or delete LOCKED_HUMAN_ITEMS.',
              'Return ONLY valid JSON:',
              '{',
              '  "upsertItems": [{ "id": "existing id to update OR empty for new", "agenda": "agenda name", "kind": "point|decision|action", "summary": "concise minutes bullet", "speakers": ["name"], "timestampSec": 0, "proofreadNote": "optional e.g. 맞으셨어요 → 마주쳤어요" }],',
              '  "glossaryFixes": [{ "wrong": "...", "right": "..." }],',
              ...(wantsDiagram ? ['  "mermaid": "flowchart LR code or null",'] : []),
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
              `RECENT_AI_ITEMS (update by id when continuing the same point):\n${JSON.stringify(editableTail)}`,
              ...(wantsDiagram
                ? [
                    `CURRENT_DIAGRAM:\n${params.currentMermaid || '(none)'}`,
                    `MEETING_FLOW:\n${params.currentItems.slice(-14).map((i) => `- [${i.agenda}/${i.kind}] ${i.summary}`).join('\n')}`,
                  ]
                : []),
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

    const parsed = parseLlmJson<{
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
      mermaid?: string | null;
    }>(content);

    const nowMs = Date.now();
    const nextItems = [...params.currentItems];

    for (const u of parsed.upsertItems ?? []) {
      const summary = stripSpeakerPrefix(u.summary?.trim() ?? '', params.speakers);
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
          rawEvidence: mergeEvidence(nextItems[existingIdx].rawEvidence, evidenceBatch),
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
          rawEvidence: evidenceBatch,
          provenance: u.proofreadNote ? 'verified' : 'ai',
          proofreadNote: u.proofreadNote?.trim() || undefined,
          updatedAtMs: nowMs,
        });
      }
    }

    const newGlossaryRules = (parsed.glossaryFixes ?? [])
      .filter((g) => g.wrong?.trim() && g.right?.trim() && g.wrong.trim() !== g.right.trim())
      .map((g) => ({ wrong: g.wrong!.trim(), right: g.right!.trim() }));

    // Fold only NEW bullets here: mergeBackgroundAgentItems must still see every existing id,
    // otherwise the stale live copy of a folded bullet would survive the merge.
    const existingIds = new Set(params.currentItems.map((i) => i.id));
    return {
      items: collapseDuplicateItems(nextItems, existingIds),
      newGlossaryRules,
      mermaid: wantsDiagram ? cleanFlowchart(parsed.mermaid, params.currentMermaid) : undefined,
      agentNote: parsed.agentNote?.trim() || undefined,
    };
  } catch {
    return null;
  }
}

/** The bullet already shows its speaker tag, so a leading "이름:" from the model would print it twice. */
export function stripSpeakerPrefix(summary: string, speakers: SpeakerCluster[]): string {
  const prefix = summary.match(/^([^:：]{1,20})[:：]\s*/);
  if (!prefix) return summary;
  const known = new Set(speakers.map((s) => s.name.replace(/\s/g, '')));
  const named = prefix[1].split(/[·,]/).map((n) => n.replace(/\s/g, ''));
  return named.every((n) => known.has(n) || /^화자\d+$/.test(n)) ? summary.slice(prefix[0].length) : summary;
}

/** Returns a usable flowchart only when it differs from the current one. */
function cleanFlowchart(raw: unknown, current: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const code = raw.replace(/^\s*```(?:mermaid)?\s*|\s*```\s*$/gi, '').trim();
  if (!/^(?:flowchart|graph)\s/i.test(code) || code === current?.trim()) return undefined;
  return code;
}

/**
 * Concurrency-safe merger between background Proofreader Agent results and
 * live human Steering edits (Human-Always-Wins invariant):
 * - Any existing item already locked by human (`provenance === 'human'`) or
 *   modified after `agentStartedAtMs` is NEVER overwritten by the background agent.
 * - Any new human item added while the background agent was in-flight is preserved.
 * - Adjacent duplicate AI bullets are collapsed deterministically afterwards.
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
    // Only human ink is protected. Offline drafts keep growing with every turn, so a
    // timestamp check would discard every proofread; turns appended meanwhile are still
    // pending and get folded in by the next pass.
    if (cur.provenance === 'human' || (cur.provenance === 'verified' && cur.updatedAtMs > agentStartedAtMs)) {
      return cur;
    }
    return { ...prop, rawEvidence: mergeEvidence(prop.rawEvidence, cur.rawEvidence) };
  });

  for (const prop of agentProposedItems) {
    if (!seenIds.has(prop.id)) {
      merged.push(prop);
    }
  }
  return collapseDuplicateItems(merged);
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

/** Numbers and decision wording are facts of one bullet, not vocabulary to replace everywhere. */
function isReusableTerm(wrong: string, right: string): boolean {
  return !/\d/.test(wrong + right) && !DECISION_CUE.test(wrong) && !DECISION_CUE.test(right);
}

/**
 * 0ms Local Fast-Path for unambiguous typo corrections (explicit arrow OR high-confidence
 * Korean jamo phonetic match on recent bullets). Avoids network RTT completely!
 * With `targetItemId`, only that bullet is matched and edited.
 */
export function tryLocalTypoPatch(
  trimmed: string,
  currentItems: StructuredMinutesItem[],
  currentMermaid: string | undefined,
  nowMs: number,
  minJamoScore: number,
  targetItemId?: string | null,
): SteeringPatchResult | null {
  if (currentItems.length === 0) return null;
  const target = targetItemId ? currentItems.find((i) => i.id === targetItemId) : undefined;

  const applyFix = (wrong: string, right: string, label: string): SteeringPatchResult | null => {
    const rule: GlossaryEntry[] = [
      { id: 'fast-typo', wrong, right, appliedCount: 1, createdAt: nowMs },
    ];
    const affected: string[] = [];
    const nextItems = currentItems.map((item) => {
      if (target && item.id !== target.id) return item;
      const applied = applyGlossaryToText(item.summary, rule);
      if (applied.replacements === 0) return item;
      affected.push(item.id);
      return { ...item, summary: applied.text, provenance: 'human' as const, updatedAtMs: nowMs };
    });
    if (affected.length === 0) return null;
    const learn = !target || isReusableTerm(wrong, right);
    return {
      items: nextItems,
      deletedIds: [],
      newGlossaryRules: learn ? [{ wrong, right }] : [],
      mermaid: currentMermaid,
      reply: `✓ ${label}(0ms): "${wrong} → ${right}" (● 확정${learn ? ' + 용어집 등록' : ''})`,
      affectedItemIds: affected,
    };
  };

  const arrowMatch = trimmed.match(
    /^(.+?)\s*(?:아니고|->|→|=)\s*(.+?)(?:(?:이)?야|에요|예요|임|로\s*고쳐줘|로\s*바꿔줘)?[.!?]?$/,
  );
  if (arrowMatch) {
    const wrong = arrowMatch[1].replace(/^방금\s*/, '').trim();
    const right = arrowMatch[2].trim();
    if (!wrong || !right || wrong === right) return null;
    return applyFix(wrong, right, '즉시 수정');
  }

  const right = stripCorrectionEnding(trimmed);
  if (right === null) return null;
  const rightTokens = right.split(/\s+/).filter(Boolean);
  if (right.length < 2 || rightTokens.length > 6) return null;

  let best = { span: '', score: 0 };
  const candidates = target ? [target] : currentItems.slice(-6).reverse();
  for (const candidate of candidates) {
    const tokens = candidate.summary.split(/\s+/).filter(Boolean);
    const minW = Math.max(1, rightTokens.length - 1);
    const maxW = Math.min(tokens.length, rightTokens.length + 1);
    for (let w = minW; w <= maxW; w++) {
      for (let s = 0; s <= tokens.length - w; s++) {
        const span = tokens.slice(s, s + w).join(' ').replace(/[.,!?]+$/, '');
        if (!span || span === right) continue;
        const score = jamoDiceSimilarity(span, right);
        if (score > best.score) best = { span, score };
      }
    }
  }

  if (!best.span || best.score < minJamoScore) return null;
  return applyFix(best.span, right, '즉시 자동 매칭');
}

const CORRECTION_ENDING =
  /^(?:방금\s*)?(.+?)(?:(?:이)?야|에요|예요|임|이야|라고\s*고쳐|로\s*수정|로\s*바꿔|였어|였음|맞아)[.!?]?$/;

/** "높은 분을 마주쳤어요야" → "높은 분을 마주쳤어요"; null when the instruction is not a bare correction. */
function stripCorrectionEnding(instruction: string): string | null {
  const m = instruction.match(CORRECTION_ENDING);
  if (!m) return null;
  const right = m[1].replace(/^['"`]|['"`]$/g, '').trim();
  return right.length >= 2 && right.split(/\s+/).length <= 6 ? right : null;
}

/** True for "X야" style corrections that name only the right wording. */
export function isBareCorrection(instruction: string): boolean {
  return stripCorrectionEnding(instruction.trim()) !== null;
}

/** A bare correction typed while its phrase was still being spoken. */
export interface PendingCorrection {
  text: string;
  createdAtMs: number;
  expiresAt: number;
}

const PENDING_CORRECTION_TTL_MS = 30_000;

export function createPendingCorrection(text: string, nowMs: number): PendingCorrection {
  return { text, createdAtMs: nowMs, expiresAt: nowMs + PENDING_CORRECTION_TTL_MS };
}

/**
 * Applies waiting corrections to bullets written or extended after they were typed.
 * Older bullets are excluded: they already failed to match and must not be rewritten later.
 */
export function applyPendingCorrections(
  pending: PendingCorrection[],
  items: StructuredMinutesItem[],
  currentMermaid: string | undefined,
  nowMs: number,
): { patches: SteeringPatchResult[]; remaining: PendingCorrection[] } {
  const patches: SteeringPatchResult[] = [];
  const remaining: PendingCorrection[] = [];
  let current = items;
  for (const p of pending) {
    if (nowMs > p.expiresAt) continue;
    const fresh = current.filter((i) => i.updatedAtMs >= p.createdAtMs);
    const right = stripCorrectionEnding(p.text.trim());
    // The phrase arrived already correct: nothing left to fix
    if (right && fresh.some((i) => i.summary.includes(right))) continue;
    const patch = fresh.length > 0 ? tryLocalTypoPatch(p.text, fresh, currentMermaid, nowMs, 0.5) : null;
    if (!patch) {
      remaining.push(p);
      continue;
    }
    patches.push(patch);
    current = mergeSteeringPatch(current, patch);
  }
  return { patches, remaining };
}

/** 0ms reclassification of the pinned bullet ("할 일로 바꿔줘", "이거 결정으로"). */
function tryLocalKindPatch(
  trimmed: string,
  currentItems: StructuredMinutesItem[],
  currentMermaid: string | undefined,
  nowMs: number,
  target: StructuredMinutesItem,
): SteeringPatchResult | null {
  const match = trimmed.match(
    /^(?:이거|이건|이걸|이것|이\s*항목은?|이\s*내용은?)?\s*(결정(?:\s*사항)?|확정|할\s*일|액션(?:\s*아이템)?|(?:핵심\s*)?요점|포인트)(?:으로|로)?\s*(?:(?:바꿔|변경|표시|처리|분류|잡아|해|잠가|고정)[가-힣\s]*)?[.!]?$/,
  );
  if (!match) return null;
  const word = match[1];
  // "확정" on a held/cancelled item may mean flipping its content, which needs the LLM
  if (word === '확정' && /보류|취소|연기|동결|중단|폐기|반대/.test(target.summary)) return null;
  const kind: MinutesItemKind = /^(?:결정|확정)/.test(word)
    ? 'decision'
    : /^(?:할|액션)/.test(word)
      ? 'action'
      : 'point';
  return {
    items: currentItems.map((item) =>
      item.id === target.id ? { ...item, kind, provenance: 'human', updatedAtMs: nowMs } : item,
    ),
    deletedIds: [],
    newGlossaryRules: [],
    mermaid: currentMermaid,
    reply: `✓ 즉시 분류(0ms): ${kind === 'decision' ? '결정' : kind === 'action' ? '할 일' : '핵심 요점'} (● 확정)`,
    affectedItemIds: [target.id],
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
  /** Bullet the user pinned; the instruction refers to exactly this item. */
  targetItemId?: string | null;
}): Promise<SteeringPatchResult> {
  const llm = resolveLlmEndpoint(params.settings, params.proxy);
  const { endpoint, headers } = llm;
  const nowMs = Date.now();
  const trimmed = params.instruction.trim();

  const target = params.targetItemId
    ? params.currentItems.find((i) => i.id === params.targetItemId)
    : undefined;

  // Must run before the typo matcher, which would read "화자 2는 하니야" as a correction
  const localRenames = parseSpeakerRenames(trimmed, params.speakers);
  if (localRenames) {
    const oldNames = new Set(
      localRenames.map((r) => resolveSpeakerByLabel(r.from, params.speakers)?.name),
    );
    return {
      items: params.currentItems,
      deletedIds: [],
      newGlossaryRules: [],
      speakerRenames: localRenames,
      mermaid: params.currentMermaid,
      reply: `✓ 화자 이름 반영(0ms): ${localRenames.map((r) => `${r.from} → ${r.to}`).join(' · ')}`,
      affectedItemIds: params.currentItems
        .filter((i) => i.speakers.some((s) => oldNames.has(s)))
        .map((i) => i.id),
    };
  }

  if (target) {
    const kindPatch = tryLocalKindPatch(trimmed, params.currentItems, params.currentMermaid, nowMs, target);
    if (kindPatch) return kindPatch;
  }

  // 0ms Instant Local Fast-Path for unambiguous typo fixes (explicit arrow OR high-confidence jamo match)
  const hasExtraActionCue = /(?:확정|잠가|잠궈|결정|보류|삭제|빼줘|지워|안건|mermaid|머메이드|다이어그램|구조도|그리고)/i.test(trimmed);
  if (!hasExtraActionCue) {
    const instant = tryLocalTypoPatch(trimmed, params.currentItems, params.currentMermaid, nowMs, 0.58, target?.id);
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
        body: llmJsonRequestBody(llm, {
          temperature: 0,
          max_tokens: wantsDiagram ? 700 : 400,
          messages: [
            {
              role: 'system',
              content: [
                'You are an autonomous real-time Meeting Minutes Steering Agent.',
                'The human director just typed a short steering instruction during a live meeting.',
                'Execute it IMMEDIATELY onto CURRENT_MINUTES with surgical precision:',
                '- If TARGET_ITEM_TO_EDIT is present, the user pinned that exact bullet: "이거/this" means it. Edit it by its id and leave every other item untouched unless the user explicitly names them.',
                '- IMPLICIT TYPO CORRECTION: The user will often give ONLY the correct phrase without quoting the misheard text (e.g. "높은 분을 마주쳤어요야" or "마주쳤어요"). Infer which phonetically/contextually broken span in CURRENT_MINUTES or RECENT_RAW_TRANSCRIPT they are correcting, replace it in the matching bullet, lock that bullet as human-steered, and emit the inferred {wrong, right} pair in glossaryFixes!',
                '- If the user supplies unheard/distant speech or a decision -> ADD or UPDATE a bullet and mark it human-locked.',
                '- If the user asks to remove/prune fluff -> put those item ids in deleteIds.',
                '- If the user identifies who a speaker is (e.g. "화자 1은 국회의원") -> emit speakerRenames with "from" as the ROSTER name or the "화자 N" label the user typed. Do NOT add a bullet for it.',
                '- If the user asks for an architecture/flow diagram or Mermaid -> generate compact horizontal "flowchart LR" Mermaid code (3-5 concise nodes, <=14 chars each, clean arrow labels, NO ``` fences) in "mermaid".',
                'Reply in the SAME language as the user instruction with a super concise 1-line confirmation (e.g. "✓ 증언 수정 + 용어집 반영").',
                'Return ONLY valid JSON:',
                '{',
                '  "upsertItems": [{ "id": "existing id to edit OR empty for new", "agenda": "...", "kind": "point|decision|action", "summary": "...", "speakers": ["..."], "timestampSec": 0 }],',
                '  "deleteIds": ["id"],',
                '  "glossaryFixes": [{ "wrong": "...", "right": "..." }],',
                '  "speakerRenames": [{ "from": "화자 1", "to": "국회의원" }],',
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
                ...(target
                  ? [
                      `TARGET_ITEM_TO_EDIT:\n${JSON.stringify({ id: target.id, agenda: target.agenda, kind: target.kind, summary: target.summary, speakers: target.speakers, timestampSec: target.timestampSec })}`,
                    ]
                  : []),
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
          const parsed = parseLlmJson<{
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
            speakerRenames?: Array<{ from?: string; to?: string }>;
            mermaid?: string | null;
            reply?: string;
          }>(content);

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

          // A bare correction ("높은 분을 마주쳤어요야") must replace something that sounds like it
          const bareCorrection = stripCorrectionEnding(trimmed);
          const newGlossaryRules = (parsed.glossaryFixes ?? [])
            .filter((g) => g.wrong?.trim() && g.right?.trim() && g.wrong.trim() !== g.right.trim())
            .map((g) => ({
              wrong: g.wrong!.trim(),
              right: bareCorrection && g.right!.trim().startsWith(bareCorrection) ? bareCorrection : g.right!.trim(),
            }))
            .filter((g) => !target || isReusableTerm(g.wrong, g.right))
            .filter((g) => !bareCorrection || jamoDiceSimilarity(g.wrong, g.right) >= 0.35)
            .filter((g) => !bareCorrection || g.wrong.length <= bareCorrection.length * 2 + 6);
          if (bareCorrection) {
            // Never trust the model's free-form rewrite for a bare correction: only its
            // {wrong, right} pair, applied as an exact replacement where `wrong` appears.
            const scoped = target ? [target.id] : params.currentItems.slice(-8).map((i) => i.id);
            for (const rule of newGlossaryRules) {
              const exact = tryLocalTypoPatch(
                `${rule.wrong} → ${rule.right}`,
                params.currentItems.filter((i) => scoped.includes(i.id)),
                params.currentMermaid,
                nowMs,
                1,
              );
              if (exact) {
                const patched = new Map(exact.items.map((i) => [i.id, i]));
                return {
                  ...exact,
                  items: params.currentItems.map((i) => patched.get(i.id) ?? i),
                  newGlossaryRules: target && !isReusableTerm(rule.wrong, rule.right) ? [] : [rule],
                  reply: `✓ "${rule.wrong} → ${rule.right}" 수정 (● 확정)`,
                };
              }
            }
            const loose =
              (target &&
                tryLocalTypoPatch(trimmed, params.currentItems, params.currentMermaid, nowMs, 0.42, target.id)) ||
              tryLocalTypoPatch(trimmed, params.currentItems, params.currentMermaid, nowMs, 0.42);
            if (loose) return loose;
            return {
              items: params.currentItems,
              deletedIds: [],
              newGlossaryRules: [],
              mermaid: params.currentMermaid,
              reply: `⚠ "${bareCorrection}"와 비슷하게 들린 구간을 찾지 못했습니다. 해당 불릿을 '이 항목 조향'으로 지정해 주세요.`,
              affectedItemIds: [],
            };
          }

          const speakerRenames = (parsed.speakerRenames ?? [])
            .map((r) => ({ from: r.from?.trim() ?? '', to: r.to?.trim() ?? '' }))
            .filter((r) => r.to && resolveSpeakerByLabel(r.from, params.speakers));

          // Retroactively apply new glossary rules to existing items (only the pinned one if targeted)
          if (newGlossaryRules.length > 0) {
            const tempGlossary: GlossaryEntry[] = newGlossaryRules.map((r, idx) => ({
              id: `tg-${idx}`,
              wrong: r.wrong,
              right: r.right,
              appliedCount: 1,
              createdAt: nowMs,
            }));
            nextItems = nextItems.map((item) => {
              if (target && item.id !== target.id) return item;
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
            speakerRenames: speakerRenames.length > 0 ? speakerRenames : undefined,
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

  // Deterministic offline fallback when no LLM API key is active (or the LLM call failed)
  const offlineTypo =
    (target &&
      tryLocalTypoPatch(trimmed, params.currentItems, params.currentMermaid, nowMs, 0.5, target.id)) ||
    tryLocalTypoPatch(trimmed, params.currentItems, params.currentMermaid, nowMs, 0.5);
  if (offlineTypo) return offlineTypo;

  // Commands that need the LLM must never be pasted into the minutes as a fake bullet
  const offlineReply = offlineCommandReply(trimmed);
  if (offlineReply) {
    return {
      items: params.currentItems,
      deletedIds: [],
      newGlossaryRules: [],
      mermaid: params.currentMermaid,
      reply: offlineReply,
      affectedItemIds: [],
    };
  }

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

const DIAGRAM_REQUEST = /mermaid|머메이드|다이어그램|구조도|흐름도|아키텍처/i;
const EDIT_REQUEST =
  /(?:압축|요약|정리해|합쳐|빼줘|지워|삭제|바꿔|고쳐|수정|보류로|확정으로|표시해)(?:줘|주세요|해)?[.!]?$/;

/** Reply for an instruction the offline engine cannot execute, or null when it should become a new bullet. */
function offlineCommandReply(instruction: string): string | null {
  if (DIAGRAM_REQUEST.test(instruction)) {
    return '⚠ 구조도 생성은 LLM 연결이 필요합니다 (설정 → LLM 키 또는 서버 프록시).';
  }
  if (EDIT_REQUEST.test(instruction)) {
    return '⚠ 이 지시는 LLM 연결이 필요합니다. 대상 문구를 찾지 못해 회의록은 그대로 두었습니다.';
  }
  return null;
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
