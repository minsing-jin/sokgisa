import { buildFinalMinutesDocument } from '../engine/livingMinutes';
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
 * Optional BYOK LLM refinement for the Living Minutes Companion.
 * CRITICAL INVARIANT: Human-locked (`●`) and verified (`◐`) blocks are strictly
 * immutable — the LLM may ONLY polish `○` (ai) prose and never paraphrase away
 * or flip the polarity of a locked fact.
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
}): Promise<{ doc: MinutesDocument; enhancedByLlm: boolean }> {
  const baseDoc = buildFinalMinutesDocument(params);
  const apiKey = params.settings.openaiApiKey.trim();
  if (!apiKey || baseDoc.blocks.length === 0) {
    return { doc: baseDoc, enhancedByLlm: false };
  }

  const baseUrl = (params.settings.openaiBaseUrl.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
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
      speaker: speakerMap.get(b.speakerId) || '화자',
      text: b.text,
    }));

  if (aiBlocks.length === 0) {
    return { doc: baseDoc, enhancedByLlm: false };
  }

  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: params.settings.openaiModel.trim() || 'gpt-4o-mini',
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              '당신은 속기사 컴패니언입니다. LOCKED_FACTS의 사실·숫자·보류/확정 뉘앙스를 절대 침해하지 마세요. 전달된 AI_BLOCKS만 간결한 회의록 문체로 다듬어 JSON {"polished":{"<id>":"다듬은 문장"}} 형식으로 답하세요.',
          },
          {
            role: 'user',
            content: `LOCKED_FACTS (변경 금지):\n${lockedFacts || '(없음)'}\n\nGLOSSARY:\n${params.glossary.map((g) => `${g.wrong}->${g.right}`).join(', ') || '(없음)'}\n\nAI_BLOCKS:\n${JSON.stringify(aiBlocks)}`,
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
      if (b.provenance !== 'ai') return b; // SACRED HUMAN / VERIFIED INK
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
