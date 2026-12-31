import type {
  AppSettings,
  FocusQuestion,
  GlossaryEntry,
  MinutesBlock,
  SpeakerCluster,
} from '../types/meeting';
import { getStoredAccountId } from '../services/account';
import type { ServerProxyCapabilities } from '../services/sttRouter';
import { applyGlossaryToText } from './glossary';

const LEADING_FILLERS =
  /^(?:(?:네|예|음|어|그|이제|근데|그래서|그리고|그러니까|아|뭐|그냥|뭔가|되게|일단|혹시|um|uh|like|so|well)(?:[,.]\s*|\s+))+/i;

const MID_STUTTERS: Array<[RegExp, string]> = [
  [/(^|\s)(\S{2,})\s*,\s*\2(?=\s|[.,!?]|$)/g, '$1$2'],
  [/(^|\s)(\S{2,})\s+\2(?=\s|[.,!?]|$)/g, '$1$2'],
  [/\s*(?:죄송해요|잠시만요)[.,]?\s*/g, ' '],
  [/(^|\s)(?:(?:이제|뭔가|되게|그냥)\s+)+/g, '$1'],
  [/(^|\s)그\s+(?=[가-힣]{2,})/g, '$1'],
  [/\s{2,}/g, ' '],
];

export interface LiveCompanionAnalysis {
  refinedText: string | null;
  ledgerKind: 'decision' | 'action' | 'none';
  ledgerSummary?: string;
  speakerSwitchHint?: boolean;
  anomaly?: {
    wrongSpan: string;
    suggestedFix: string;
    gist: string;
  };
}

/**
 * Instant zero-latency fallback refiner when no LLM endpoint is configured.
 * Keeps every factual entity, number, negation, and glossary fix verbatim.
 */
export function refineSpokenKoreanOffline(raw: string, glossary: GlossaryEntry[]): string {
  const { text: glossed } = applyGlossaryToText(raw, glossary);
  let cleaned = glossed.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned.length <= 24) return cleaned;

  cleaned = cleaned.replace(LEADING_FILLERS, '').trim();
  for (const [rx, rep] of MID_STUTTERS) {
    cleaned = cleaned.replace(rx, rep);
  }
  cleaned = cleaned.replace(/\s+([.,?])/g, '$1').replace(/^[,.]\s*/, '').trim();
  return cleaned.length >= 6 ? cleaned : glossed.trim();
}

/**
 * True real-time Multilingual LLM Companion analyzer.
 * Given a newly settled block + human-steered meeting context (agenda, roster,
 * glossary, locked facts), runs ONE fast LLM call to:
 *   1) Refine spoken transcript into concise structured minutes prose (same language)
 *   2) Classify real decisions / action items accurately
 *   3) Detect high-impact semantic ASR anomalies even when acoustic confidence is high
 *      (e.g. meaning inversions, broken proper nouns/jargon) -> feeds Focus Question (1-2 key fix!)
 */
export async function analyzeBlockWithLlmCompanion(params: {
  block: MinutesBlock;
  recentBlocks: MinutesBlock[];
  agendaTitle: string;
  glossary: GlossaryEntry[];
  lockedFacts: string[];
  speakers: SpeakerCluster[];
  settings: AppSettings;
  proxy: ServerProxyCapabilities;
}): Promise<LiveCompanionAnalysis | null> {
  if (params.block.provenance === 'human') return null;

  const llm = resolveLlmEndpoint(params.settings, params.proxy);
  const { endpoint, headers } = llm;
  if (!endpoint) return null;

  const speakerMap = new Map(params.speakers.map((s) => [s.id, s.name]));
  const roster = params.speakers.map((s) => s.name).join(', ');
  const gloss = params.glossary.map((g) => `${g.wrong} → ${g.right}`).join(', ');
  const prevContext = params.recentBlocks
    .slice(-3)
    .map((b) => `${speakerMap.get(b.speakerId) ?? '화자'}: ${b.text}`)
    .join('\n');

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: llmJsonRequestBody(llm, {
        temperature: 0.1,
        max_tokens: 320,
        messages: [
          {
            role: 'system',
            content: [
              'You are a real-time multilingual stenographer companion.',
              'NEVER contradict or alter human LOCKED_FACTS. Reply in the SAME language as the utterance.',
              'Return ONLY valid JSON:',
              '{',
              '  "refinedText": "concise, clean minutes sentence(s) keeping all facts/numbers/negations intact",',
              '  "ledgerKind": "decision" | "action" | "none",',
              '  "ledgerSummary": "optional <=12 char label or concise decision/action",',
              '  "speakerSwitchHint": boolean (true ONLY if tone/role clearly switches between questioner and respondent vs previous block),',
              '  "anomaly": null OR { "wrongSpan": "exact suspicious word/phrase from utterance", "suggestedFix": "most likely intended word", "gist": "2-6 char reason e.g. 문맥오류/용어" }',
              '}',
              'Emit "anomaly" ONLY when a word/phrase is clearly an ASR misrecognition (phonetically close, contextually broken, or meaning-inverting in any language). If nothing is clearly broken, set "anomaly": null.',
            ].join('\n'),
          },
          {
            role: 'user',
            content: [
              `AGENDA: ${params.agendaTitle}`,
              `ROSTER: ${roster}`,
              `GLOSSARY: ${gloss || '(none)'}`,
              `LOCKED_FACTS: ${params.lockedFacts.slice(-6).join(' | ') || '(none)'}`,
              `PREVIOUS:\n${prevContext || '(start of meeting)'}`,
              `CURRENT_SPEAKER: ${speakerMap.get(params.block.speakerId) ?? 'Speaker'}`,
              `CURRENT_UTTERANCE: ${params.block.rawText}`,
            ].join('\n'),
          },
        ],
      }),
    });

    if (!res.ok) return null;
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json.choices?.[0]?.message?.content;
    if (!content) return null;

    const parsed = parseLlmJson<Partial<LiveCompanionAnalysis>>(content);
    const anomaly =
      parsed.anomaly &&
      typeof parsed.anomaly.wrongSpan === 'string' &&
      typeof parsed.anomaly.suggestedFix === 'string' &&
      parsed.anomaly.wrongSpan.trim() !== parsed.anomaly.suggestedFix.trim() &&
      params.block.rawText.includes(parsed.anomaly.wrongSpan.trim())
        ? {
            wrongSpan: parsed.anomaly.wrongSpan.trim(),
            suggestedFix: parsed.anomaly.suggestedFix.trim(),
            gist: (parsed.anomaly.gist || '오인식?').slice(0, 12),
          }
        : undefined;

    return {
      refinedText:
        typeof parsed.refinedText === 'string' && parsed.refinedText.trim().length >= 4
          ? parsed.refinedText.trim()
          : null,
      ledgerKind:
        parsed.ledgerKind === 'decision' || parsed.ledgerKind === 'action'
          ? parsed.ledgerKind
          : 'none',
      ledgerSummary:
        typeof parsed.ledgerSummary === 'string' ? parsed.ledgerSummary.trim() : undefined,
      speakerSwitchHint: Boolean(parsed.speakerSwitchHint),
      anomaly,
    };
  } catch {
    return null;
  }
}

export function buildFocusQuestionFromAnomaly(
  block: MinutesBlock,
  anomaly: NonNullable<LiveCompanionAnalysis['anomaly']>,
): FocusQuestion {
  return {
    id: `fq-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    kind: 'risk',
    blockId: block.id,
    timestampSec: block.timestampSec,
    gist: anomaly.gist,
    targetSpan: anomaly.wrongSpan,
    options: [
      { label: anomaly.suggestedFix, value: anomaly.suggestedFix },
      { label: anomaly.wrongSpan, value: anomaly.wrongSpan },
    ],
    origin: 'ai',
    createdAtMs: Date.now(),
    state: 'open',
  };
}

export interface LlmEndpoint {
  endpoint: string | null;
  headers: Record<string, string>;
  model: string;
  /** OpenRouter accepts `reasoning`/`provider`/`response_format`; plain OpenAI-compatible gateways may reject them. */
  openRouterExtras: boolean;
}

/** Default model when the server proxy fronts an OpenAI-compatible gateway. */
export const MYPROXY_DEFAULT_MODEL = 'claude-sonnet-4.5';

export function resolveLlmEndpoint(
  settings: AppSettings,
  proxy: ServerProxyCapabilities,
): LlmEndpoint {
  if (settings.openrouterApiKey.trim()) {
    return {
      endpoint: 'https://openrouter.ai/api/v1/chat/completions',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.openrouterApiKey.trim()}`,
      },
      model: settings.llmModel.trim() || 'google/gemini-3.1-flash-lite',
      openRouterExtras: true,
    };
  }
  if (settings.openaiApiKey.trim()) {
    const base = (settings.llmBaseUrl.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
    return {
      endpoint: `${base}/chat/completions`,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.openaiApiKey.trim()}`,
      },
      model: settings.llmModel.includes('/') ? 'gpt-4o-mini' : settings.llmModel.trim() || 'gpt-4o-mini',
      openRouterExtras: false,
    };
  }
  if (proxy.hasMyProxy || proxy.hasOpenRouter || proxy.hasOpenAi) {
    // Server-side keys are metered against the account quota on the hosted Worker
    const accountId = getStoredAccountId();
    return {
      endpoint: '/api/llm/chat',
      headers: {
        'Content-Type': 'application/json',
        ...(accountId ? { Authorization: `Bearer ${accountId}` } : {}),
      },
      model: proxy.hasMyProxy ? MYPROXY_DEFAULT_MODEL : proxy.hasOpenRouter ? 'google/gemini-3.1-flash-lite' : 'gpt-4o-mini',
      openRouterExtras: !proxy.hasMyProxy && proxy.hasOpenRouter,
    };
  }
  return { endpoint: null, headers: {}, model: '', openRouterExtras: false };
}

/**
 * Chat-completions body for a JSON-returning call. OpenRouter-only knobs are
 * attached only when the endpoint accepts them.
 */
export function llmJsonRequestBody(
  llm: Pick<LlmEndpoint, 'model' | 'openRouterExtras'>,
  body: { temperature: number; max_tokens?: number; messages: Array<{ role: string; content: string }> },
): string {
  return JSON.stringify({
    model: llm.model,
    ...body,
    ...(llm.openRouterExtras
      ? { reasoning: { effort: 'none' }, provider: { sort: 'latency' }, response_format: { type: 'json_object' } }
      : {}),
  });
}

/** Parses model JSON output, tolerating ```json fences and prose around the object. */
export function parseLlmJson<T>(content: string): T {
  const trimmed = content.trim();
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const unfenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
    const start = unfenced.indexOf('{');
    const end = unfenced.lastIndexOf('}');
    if (start === -1 || end <= start) throw new SyntaxError('No JSON object in LLM output');
    return JSON.parse(unfenced.slice(start, end + 1)) as T;
  }
}
