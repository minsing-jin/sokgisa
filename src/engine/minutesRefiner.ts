import type { AppSettings, GlossaryEntry, MinutesBlock, SpeakerCluster } from '../types/meeting';
import { applyGlossaryToText } from './glossary';

const LEADING_FILLERS =
  /^(?:(?:네|예|음|어|그|이제|근데|그래서|그리고|그러니까|아|뭐|그냥|뭔가|되게|일단|혹시)(?:[,.]\s*|\s+))+/;

const MID_STUTTERS: Array<[RegExp, string]> = [
  [/(^|\s)(\S{2,})\s*,\s*\2(?=\s|[.,!?]|$)/g, '$1$2'],
  [/(^|\s)(\S{2,})\s+\2(?=\s|[.,!?]|$)/g, '$1$2'],
  [/\s*(?:죄송해요|잠시만요)[.,]?\s*/g, ' '],
  [/(^|\s)(?:(?:이제|뭔가|되게|그냥)\s+)+/g, '$1'],
  [/(^|\s)그\s+(?=[가-힣]{2,})/g, '$1'],
  [/\s{2,}/g, ' '],
];
/**
 * Deterministic Korean spoken-to-minutes refiner (instant, zero latency, offline).
 * Strips hesitations, fillers, and stutters while preserving every factual entity,
 * number, negation, and glossary fix verbatim.
 */
export function refineSpokenKoreanOffline(raw: string, glossary: GlossaryEntry[]): string {
  const { text: glossed } = applyGlossaryToText(raw, glossary);
  let cleaned = glossed.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';

  // Keep short direct answers intact (e.g., "네, 아까 말씀드린 내용이 그대로.")
  if (cleaned.length <= 24) {
    return cleaned;
  }

  cleaned = cleaned.replace(LEADING_FILLERS, '').trim();
  for (const [rx, rep] of MID_STUTTERS) {
    cleaned = cleaned.replace(rx, rep);
  }
  cleaned = cleaned.replace(/\s+([.,?])/g, '$1').replace(/^[,.]\s*/, '').trim();

  // Never collapse a line into empty text
  return cleaned.length >= 6 ? cleaned : glossed.trim();
}

/**
 * Optional real-time BYOK LLM refiner for newly settled blocks.
 * Runs asynchronously on a settled `○` block without ever touching `●` human ink,
 * and returns a `surface` or `semantic` proposal following DESIGN_SYSTEM.md §6.4.
 */
export async function refineBlockWithLlm(params: {
  block: MinutesBlock;
  agendaTitle: string;
  glossary: GlossaryEntry[];
  lockedFacts: string[];
  speakers: SpeakerCluster[];
  settings: AppSettings;
}): Promise<string | null> {
  const apiKey = params.settings.openaiApiKey.trim();
  if (!apiKey || params.block.provenance === 'human') return null;

  const baseUrl = (params.settings.openaiBaseUrl.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const spName = params.speakers.find((s) => s.id === params.block.speakerId)?.name ?? '화자';
  const gloss = params.glossary.map((g) => `${g.wrong}→${g.right}`).join(', ');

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
        max_tokens: 180,
        messages: [
          {
            role: 'system',
            content:
              '당신은 속기사 실시간 컴패니언입니다. 전달된 구어체 1개 발화 블록을 사실·숫자·부정어·고유명사를 단 하나도 바꾸지 말고 간결한 한국어 회의록 문장(1~2문장)으로만 다듬으세요. 설명 없이 다듬은 문장만 출력하세요.',
          },
          {
            role: 'user',
            content: `안건: ${params.agendaTitle}\n화자: ${spName}\n용어집: ${gloss || '없음'}\n확정 사실: ${params.lockedFacts.slice(-5).join(' / ') || '없음'}\n원문: ${params.block.rawText}`,
          },
        ],
      }),
    });

    if (!res.ok) return null;
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const refined = json.choices?.[0]?.message?.content?.trim();
    if (!refined || refined === params.block.text) return null;
    return refined;
  } catch {
    return null;
  }
}
