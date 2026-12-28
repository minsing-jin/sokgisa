import { buildFinalMinutesDocument } from '../engine/livingMinutes';
import { resolveLlmEndpoint } from '../engine/minutesRefiner';
import type { ServerProxyCapabilities } from './sttRouter';
import type {
  AppSettings,
  GlossaryEntry,
  LedgerItem,
  MinutesBlock,
  MinutesDocument,
  SpeakerCluster,
  VerifyCard,
} from '../types/meeting';
import { formatTime } from '../types/meeting';

/**
 * Optional LLM polish for final minutes (OpenRouter / OpenAI / server proxy).
 * CRITICAL INVARIANT: Human-locked (`●`) and verified (`◐`) blocks are strictly
 * immutable — the LLM may ONLY polish `○` (ai) prose in the same language.
 */
export async function finalizeMinutesWithOptionalLlm(params: {
  title: string;
  durationSec: number;
  blocks: MinutesBlock[];
  ledger: LedgerItem[];
  verifyCards: VerifyCard[];
  glossary: GlossaryEntry[];
  speakers: SpeakerCluster[];
  settings: AppSettings;
  proxy: ServerProxyCapabilities;
}): Promise<{ doc: MinutesDocument; enhancedByLlm: boolean }> {
  const baseDoc = buildFinalMinutesDocument(params);
  const { endpoint, headers, model } = resolveLlmEndpoint(params.settings, params.proxy);
  if (!endpoint || baseDoc.blocks.length === 0) {
    return { doc: baseDoc, enhancedByLlm: false };
  }

  const speakerMap = new Map(params.speakers.map((s) => [s.id, s.name]));
  const lockedFacts = baseDoc.blocks
    .filter((b) => b.provenance !== 'ai')
    .map((b) => `[${formatTime(b.timestampSec)}] ${b.text}`)
    .join('\n');

  const aiBlocks = baseDoc.blocks
    .filter((b) => b.provenance === 'ai')
    .map((b) => ({
      id: b.id,
      time: formatTime(b.timestampSec),
      speaker: speakerMap.get(b.speakerId) || 'Speaker',
      text: b.text,
    }));

  if (aiBlocks.length === 0) {
    return { doc: baseDoc, enhancedByLlm: false };
  }

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              'You are a multilingual stenographer companion. NEVER alter, contradict, or soften LOCKED_FACTS. Polish ONLY the provided AI_BLOCKS into concise minutes prose in their original language. Return JSON {"polished":{"<id>":"polished text"}}.',
          },
          {
            role: 'user',
            content: `LOCKED_FACTS:\n${lockedFacts || '(none)'}\n\nGLOSSARY:\n${params.glossary.map((g) => `${g.wrong}->${g.right}`).join(', ') || '(none)'}\n\nAI_BLOCKS:\n${JSON.stringify(aiBlocks)}`,
          },
        ],
      }),
    });

    if (!res.ok) return { doc: baseDoc, enhancedByLlm: false };
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json.choices?.[0]?.message?.content;
    if (!content) return { doc: baseDoc, enhancedByLlm: false };

    const parsed = JSON.parse(content) as { polished?: Record<string, string> };
    const polished = parsed.polished ?? {};

    const mergedBlocks = baseDoc.blocks.map((b) => {
      if (b.provenance !== 'ai') return b;
      const next = polished[b.id]?.trim();
      return next ? { ...b, text: next, revisedOnce: true } : b;
    });

    return {
      doc: buildFinalMinutesDocument({
        ...params,
        blocks: mergedBlocks,
        verifyCards: [],
      }),
      enhancedByLlm: true,
    };
  } catch {
    return { doc: baseDoc, enhancedByLlm: false };
  }
}
