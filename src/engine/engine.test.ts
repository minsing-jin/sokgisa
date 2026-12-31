import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applySteeringChatInstruction,
  exportStructuredMinutesMarkdown,
  mergeBackgroundAgentItems,
  mergeSteeringPatch,
  parseSpeakerRenames,
  renameItemSpeakers,
  runProofreaderAndSynthesizerAgent,
  synthesizeMinutesOffline,
  applyPendingCorrections,
  stripSpeakerPrefix,
  createPendingCorrection,
} from './agenticMinutes';
import { parseComposerInput, parsePreFlightPaste } from './composerParser';
import { addOrUpdateGlossaryRule, applyGlossaryToText, detectFlaggedSpans } from './glossary';
import {
  applyAmberDotBudget,
  applyGlossaryToBlocks,
  buildFinalMinutesDocument,
  exportLivingMinutesMarkdown,
  ingestUtteranceIntoBlocks,
  reassignSpeakerCluster,
} from './livingMinutes';
import {
  buildFocusQuestionFromAnomaly,
  llmJsonRequestBody,
  parseLlmJson,
  refineSpokenKoreanOffline,
  resolveLlmEndpoint,
} from './minutesRefiner';
import { buildRankedWrapUpQueue } from './verifyGate';
import { resolveSttRoute } from '../services/sttRouter';
import { DEFAULT_SETTINGS } from '../services/storage';
import type {
  MinutesBlock,
  SpeakerCluster,
  StructuredMinutesItem,
  TranscriptUtterance,
} from '../types/meeting';

const SPEAKERS: SpeakerCluster[] = [
  { id: 'sp-1', key: 1, name: '화자 1', isNamed: false },
  { id: 'sp-2', key: 2, name: '화자 2', isNamed: false },
];

function makeUtt(
  id: string,
  timestampSec: number,
  text: string,
  confidence = 0.9,
  speakerId = 'sp-1',
): TranscriptUtterance {
  return {
    id,
    timestampSec,
    endSec: timestampSec + 4,
    rawText: text,
    text,
    speakerId,
    confidence,
    isFinal: true,
    flaggedSpans: detectFlaggedSpans(text, confidence, []),
  };
}

describe('Deterministic Composer Sigil Parser & Pre-Flight Paste', () => {
  it('routes plain text as 0ms additive locked fact with T-10s backdate and echo', () => {
    const cmd = parseComposerInput('김팀장이 예산 2억 보류하자고 반대');
    expect(cmd?.kind).toBe('fact');
    expect(cmd?.destructive).toBe(false);
    expect(cmd?.kind === 'fact' && cmd.backdateSec).toBe(10);
    expect(cmd?.echo).toContain('●');
  });

  it('routes @, /안건, /결정, /용어, !, - 할 일 deterministically and flags destructive ops', () => {
    expect(parseComposerInput('@박의원 예산은 동결합시다')?.kind).toBe('speaker');
    expect(parseComposerInput('/안건 2분기 배포 일정')?.kind).toBe('agenda');
    expect(parseComposerInput('/결정 신규 서버 증설 보류')?.kind).toBe('decision');
    expect(parseComposerInput('/용어 맞으셨어요=마주쳤어요')?.kind).toBe('term');
    expect(parseComposerInput('!신규 서버 증설 보류')?.kind).toBe('decision');
    const todo = parseComposerInput('- @지영 QA 체크리스트 공유');
    expect(todo?.kind === 'todo' && todo.owner).toBe('지영');

    const flip = parseComposerInput('!보류로 변경: 예산 2억');
    expect(flip?.destructive).toBe(true);
    expect(flip?.kind).toBe('flip-polarity');

    const prune = parseComposerInput('-- 잡담');
    expect(prune?.destructive).toBe(true);
    expect(prune?.kind).toBe('prune');
  });

  it('parses 1-line pre-flight paste in <1ms without blocking Start', () => {
    const seeded = parsePreFlightPaste('민수 지영 현우 / 2분기 예산, 배포 일정');
    expect(seeded.attendees).toEqual(['민수', '지영', '현우']);
    expect(seeded.agendas).toEqual(['2분기 예산', '배포 일정']);
  });

  it('supports < backdate modifier', () => {
    const cmd = parseComposerInput('< 멀리서 들린 반대 의견');
    expect(cmd?.kind === 'fact' && cmd.backdateSec).toBe(20);
  });
});

describe('Living Minutes Engine Invariants', () => {
  it('enforces Amber Dot Budget (<= 1 per 2 minutes) ranked by impact', () => {
    const blocks: MinutesBlock[] = [1, 2, 3, 4].map((n) => ({
      id: `b-${n}`,
      timestampSec: n * 20,
      endSec: n * 20 + 5,
      speakerId: 'sp-1',
      agendaTitle: '안건 1',
      rawText: n === 3 ? '예산 2억 원 동결 및 보류' : '일반 발언 내용',
      text: n === 3 ? '예산 2억 원 동결 및 보류' : '일반 발언 내용',
      status: 'settled',
      provenance: 'ai',
      confidence: 0.65,
      impactScore: n === 3 ? 95 : 30,
      showAmberDot: false,
      sourceUtteranceIds: [],
      flaggedSpans: [],
    }));

    const budgeted = applyAmberDotBudget(blocks, 180); // 180s => max 1 dot
    const dotted = budgeted.filter((b) => b.showAmberDot);
    expect(dotted).toHaveLength(1);
    expect(dotted[0].id).toBe('b-3');
  });

  it('dedupes nearby ASR utterance into human-locked fact without overwriting human wording', () => {
    const humanBlock: MinutesBlock = {
      id: 'b-human',
      timestampSec: 50,
      endSec: 54,
      speakerId: 'sp-1',
      agendaTitle: '증언',
      rawText: "매니저가 '못 본 척 무시해' 발언",
      text: "매니저가 '못 본 척 무시해' 발언",
      status: 'settled',
      provenance: 'human',
      confidence: 1,
      impactScore: 100,
      showAmberDot: false,
      sourceUtteranceIds: [],
      flaggedSpans: [],
    };

    const lateAsr = makeUtt('u-1', 55, '그 매니저가 따라오는 멤버들에게 못 본 척 무시해 라고 하셨어요', 0.7);
    const { blocks } = ingestUtteranceIntoBlocks({
      blocks: [humanBlock],
      utterance: lateAsr,
      currentAgenda: '증언',
      glossary: [],
      durationSec: 60,
    });

    expect(blocks).toHaveLength(1);
    expect(blocks[0].text).toBe("매니저가 '못 본 척 무시해' 발언");
    expect(blocks[0].sourceUtteranceIds).toContain('u-1');
  });

  it('propagates cluster speaker assignment and live glossary without touching human ink', () => {
    const u1 = makeUtt('u1', 10, '어떤 높은 분이 많이 맞으셨어요.', 0.78, 'sp-1');
    const u2 = makeUtt('u2', 30, '몇 번 정도 맞으셨어요.', 0.78, 'sp-1');

    let { blocks } = ingestUtteranceIntoBlocks({
      blocks: [],
      utterance: u1,
      currentAgenda: '증언',
      glossary: [],
      durationSec: 60,
    });
    ({ blocks } = ingestUtteranceIntoBlocks({
      blocks,
      utterance: u2,
      currentAgenda: '증언',
      glossary: [],
      durationSec: 60,
    }));

    const reassigned = reassignSpeakerCluster(blocks, blocks[0].id, 'sp-2', true);
    expect(reassigned.every((b) => b.speakerId === 'sp-2')).toBe(true);

    const { glossary } = addOrUpdateGlossaryRule([], [u1, u2], '맞으셨어요', '마주쳤어요');
    const fixed = applyGlossaryToBlocks(reassigned, glossary);
    expect(fixed[0].text).toContain('마주쳤어요');
    expect(fixed[1].text).toContain('마주쳤어요');
    expect(applyGlossaryToText('또 맞으셨어요', glossary).text).toBe('또 마주쳤어요');
  });

  it('builds Zero-HITL ranked wrap-up queue and 2nd-projection agenda minutes', () => {
    const u1 = makeUtt('u1', 15, '2분기 예산은 2억 원으로 보류합니다.', 0.7, 'sp-1');
    const u2 = makeUtt('u2', 40, '네 알겠습니다. 확인하겠습니다.', 0.92, 'sp-2');

    let { blocks, newLedgerItems } = ingestUtteranceIntoBlocks({
      blocks: [],
      utterance: u1,
      currentAgenda: '예산 검토',
      glossary: [],
      durationSec: 120,
    });
    const r2 = ingestUtteranceIntoBlocks({
      blocks,
      utterance: u2,
      currentAgenda: '일정 확인',
      glossary: [],
      durationSec: 120,
    });
    blocks = r2.blocks;

    // Zero keys pressed during meeting -> queue still catches decision + unnamed speakers
    const queue = buildRankedWrapUpQueue(blocks, SPEAKERS, 7);
    expect(queue.some((q) => q.reason === 'decision')).toBe(true);
    expect(queue.some((q) => q.reason === 'speaker')).toBe(true);

    const doc = buildFinalMinutesDocument({
      title: '2분기 회의',
      durationSec: 120,
      blocks,
      ledger: [...newLedgerItems, ...r2.newLedgerItems],
      verifyCards: queue.map((q) => ({ ...q, status: 'confirmed' })),
      glossary: [],
      speakers: [
        { id: 'sp-1', key: 1, name: '김팀장', isNamed: true },
        { id: 'sp-2', key: 2, name: '박의원', isNamed: true },
      ],
    });

    expect(doc.byAgenda.map((g) => g.agendaTitle)).toEqual(['예산 검토', '일정 확인']);
    const md = exportLivingMinutesMarkdown(doc, true);
    expect(md).toContain('### 예산 검토');
    expect(md).toContain('검증률:');
  });

  it('refines raw Korean spoken fillers into concise minutes prose while preserving glossary & facts', () => {
    const raw = '네, 근데 저는 이제 되게 어떤 높은 분을 많이 맞으셨어요.';
    const refined = refineSpokenKoreanOffline(raw, [
      { id: 'g1', wrong: '맞으셨어요', right: '마주쳤어요', appliedCount: 1, createdAt: 1 },
    ]);
    expect(refined).not.toMatch(/^네,/);
    expect(refined).not.toContain('되게');
    expect(refined).toContain('마주쳤어요');
  });
});

describe('Multilingual SOTA STT Router & Focus Question', () => {
  it('prioritizes AssemblyAI 3.7 #1 for multi-party meetings, falling back to Soniox (KO) / Deepgram (EN) / Local', () => {
    const proxy = { hasAssemblyAi: false, hasOpenAi: true, hasOpenRouter: true };
    const withAll = {
      ...DEFAULT_SETTINGS,
      assemblyAiApiKey: 'aai_test',
      sonioxApiKey: 'sx_test',
      deepgramApiKey: 'dg_test',
    };
    expect(resolveSttRoute({ ...withAll, language: 'ko' }, proxy).primary).toBe('assemblyai');
    expect(resolveSttRoute({ ...withAll, language: 'en' }, proxy).primary).toBe('assemblyai');

    const withoutAai = { ...withAll, assemblyAiApiKey: '' };
    expect(resolveSttRoute({ ...withoutAai, language: 'ko' }, proxy).primary).toBe('soniox');
    expect(resolveSttRoute({ ...withoutAai, language: 'en' }, proxy).primary).toBe('deepgram');

    expect(resolveSttRoute({ ...withAll, privacyMode: 'local-only' }, proxy).primary).toBe('whisperlivekit');
  });
  it('builds a 1-2 digit Focus Question from an LLM semantic anomaly', () => {
    const block: MinutesBlock = {
      id: 'b-anom',
      timestampSec: 140,
      endSec: 145,
      speakerId: 'sp-1',
      agendaTitle: '증언',
      rawText: '높은 분을 많이 맞으셨어요.',
      text: '높은 분을 많이 맞으셨어요.',
      status: 'settled',
      provenance: 'ai',
      confidence: 0.78,
      impactScore: 50,
      showAmberDot: false,
      sourceUtteranceIds: [],
      flaggedSpans: [],
    };
    const q = buildFocusQuestionFromAnomaly(block, {
      wrongSpan: '맞으셨어요',
      suggestedFix: '마주쳤어요',
      gist: '문맥오류',
    });
    expect(q.options.map((o) => o.value)).toEqual(['마주쳤어요', '맞으셨어요']);
    expect(q.targetSpan).toBe('맞으셨어요');
  });
});

describe('v4 Agentic Live Minutes & Real-Time Steering Chat', () => {
  it('synthesizes raw turns into agenda bullets and applies natural-language steering immediately', async () => {
    const utts = [
      makeUtt('u1', 15, '어떤 높은 볼에 많이 맞으셨어요. 인사를 한 번도 안 받으셨고.', 0.78, 'sp-1'),
    ];
    const items = synthesizeMinutesOffline({
      currentItems: [],
      newUtterances: utts,
      currentAgenda: '추가 질의',
      speakers: [{ id: 'sp-1', key: 1, name: '하니', isNamed: true }],
      glossary: [],
    });
    expect(items).toHaveLength(1);
    expect(items[0].agenda).toBe('추가 질의');
    // Testimony ("인사를 안 받으셨고") is a discussion point, not a meeting decision
    expect(items[0].kind).toBe('point');

    const patch = await applySteeringChatInstruction({
      instruction: '방금 맞으셨어요 아니고 마주쳤어요야',
      currentItems: items,
      recentUtterances: utts,
      currentAgenda: '추가 질의',
      elapsedSec: 30,
      speakers: [{ id: 'sp-1', key: 1, name: '하니', isNamed: true }],
      glossary: [],
      settings: DEFAULT_SETTINGS,
      proxy: { hasAssemblyAi: false, hasOpenAi: false, hasOpenRouter: false },
    });
    expect(patch.items[0].summary).toContain('마주쳤어요');
    expect(patch.items[0].provenance).toBe('human');
    expect(patch.newGlossaryRules).toEqual([{ wrong: '맞으셨어요', right: '마주쳤어요' }]);

    const md = exportStructuredMinutesMarkdown({
      title: '국정감사 회의록',
      dateIso: '2026-12-29',
      durationSec: 60,
      items: patch.items,
      mermaid: 'flowchart LR\n  A[질의] --> B[증언]',
      glossary: [{ id: 'g1', wrong: '맞으셨어요', right: '마주쳤어요', appliedCount: 1, createdAt: 1 }],
    });
    expect(md).toContain('### 추가 질의');
    expect(md).toContain('```mermaid');
  });

  it('prevents stale background proofreader from overwriting concurrent human Steering edits', () => {
    const agentStartedAt = 1000;
    const latestAfterHumanSteer = [
      {
        id: 'mi-1',
        agenda: '증언',
        kind: 'decision' as const,
        summary: '높은 분을 많이 마주쳤고 인사를 안 받으심',
        speakers: ['하니'],
        timestampSec: 47,
        rawEvidence: '...',
        provenance: 'human' as const,
        updatedAtMs: 1500,
      },
      {
        id: 'mi-human-new',
        agenda: '증언',
        kind: 'decision' as const,
        summary: '원거리 김팀장: 2억 보류 반대',
        speakers: ['김팀장'],
        timestampSec: 50,
        rawEvidence: '[Steering]',
        provenance: 'human' as const,
        updatedAtMs: 1600,
      },
    ];
    const staleAgentProposal = [
      {
        id: 'mi-1',
        agenda: '증언',
        kind: 'point' as const,
        summary: '높은 볼에 많이 맞으셨고 인사 안 받으심',
        speakers: ['하니'],
        timestampSec: 47,
        rawEvidence: '...',
        provenance: 'verified' as const,
        updatedAtMs: 1200,
      },
      {
        id: 'mi-ai-new',
        agenda: '증언',
        kind: 'point' as const,
        summary: '후속 질문 정리',
        speakers: ['국회의원'],
        timestampSec: 55,
        rawEvidence: '...',
        provenance: 'ai' as const,
        updatedAtMs: 1200,
      },
    ];

    const merged = mergeBackgroundAgentItems(latestAfterHumanSteer, staleAgentProposal, agentStartedAt);
    expect(merged.find((i) => i.id === 'mi-1')?.summary).toBe('높은 분을 많이 마주쳤고 인사를 안 받으심');
    expect(merged.find((i) => i.id === 'mi-1')?.provenance).toBe('human');
    expect(merged.some((i) => i.id === 'mi-human-new')).toBe(true);
    expect(merged.some((i) => i.id === 'mi-ai-new')).toBe(true);
  });

  it('applies a proofread to an AI draft even if the offline synthesizer grew it meanwhile', () => {
    const draft = {
      id: 'mi-1',
      agenda: '증언',
      kind: 'point' as const,
      summary: '어떤 높은 볼에 많이 맞으셨어요. 한 몇 번 정도?',
      speakers: ['하니'],
      timestampSec: 28,
      rawEvidence: '[00:28] 하니: 어떤 높은 볼에 많이 맞으셨어요.\n[00:31] 하니: 한 몇 번 정도?',
      provenance: 'ai' as const,
      updatedAtMs: 2000,
    };
    const proofread = {
      ...draft,
      summary: '어떤 높은 분을 많이 마주쳤다고 증언',
      rawEvidence: '[00:28] 하니: 어떤 높은 볼에 많이 맞으셨어요.',
      provenance: 'verified' as const,
      proofreadNote: '맞으셨어요 → 마주쳤어요',
      updatedAtMs: 2500,
    };
    const merged = mergeBackgroundAgentItems([draft], [proofread], 1000);
    expect(merged[0].summary).toBe('어떤 높은 분을 많이 마주쳤다고 증언');
    expect(merged[0].provenance).toBe('verified');
    expect(merged[0].rawEvidence).toContain('한 몇 번 정도?');
  });

  it('infers and corrects a misheard phrase when user supplies ONLY the corrected text', async () => {
    const currentItems = [
      {
        id: 'mi-1',
        agenda: '추가 질의',
        kind: 'point' as const,
        summary: '데뷔 초반부터 어떤 높은 볼에 맞으셨어요 인사를 안 받으심',
        speakers: ['하니'],
        timestampSec: 47,
        rawEvidence: '높은 볼에 맞으셨어요',
        provenance: 'ai' as const,
        updatedAtMs: 1000,
      },
    ];
    const patch = await applySteeringChatInstruction({
      instruction: '높은 분을 마주쳤어요야',
      currentItems,
      recentUtterances: [],
      currentAgenda: '추가 질의',
      elapsedSec: 52,
      speakers: SPEAKERS,
      glossary: [],
      settings: DEFAULT_SETTINGS,
      proxy: { hasAssemblyAi: false, hasOpenAi: false, hasOpenRouter: false },
    });
    expect(patch.items[0].summary).toContain('높은 분을 마주쳤어요');
    expect(patch.items[0].provenance).toBe('human');
    expect(patch.newGlossaryRules).toEqual([
      { wrong: '높은 볼에 맞으셨어요', right: '높은 분을 마주쳤어요' },
    ]);
  });

  it('preserves new live STT bullets that arrive while a Steering LLM call is in-flight', () => {
    const latestWithConcurrentStt = [
      {
        id: 'mi-1',
        agenda: '안건 1',
        kind: 'point' as const,
        summary: '예산 2억 검토',
        speakers: ['김팀장'],
        timestampSec: 10,
        rawEvidence: '...',
        provenance: 'ai' as const,
        updatedAtMs: 1000,
      },
      {
        id: 'mi-live-arrived-during-llm',
        agenda: '안건 1',
        kind: 'point' as const,
        summary: '방금 새로 들어온 실시간 발화',
        speakers: ['박대리'],
        timestampSec: 18,
        rawEvidence: '...',
        provenance: 'ai' as const,
        updatedAtMs: 1500,
      },
    ];
    const patch = {
      items: [
        {
          ...latestWithConcurrentStt[0],
          kind: 'decision' as const,
          summary: '예산 2억 보류 확정',
          provenance: 'human' as const,
          updatedAtMs: 1600,
        },
      ],
      deletedIds: [],
      newGlossaryRules: [],
      reply: '✓ 확정',
      affectedItemIds: ['mi-1'],
    };

    const merged = mergeSteeringPatch(latestWithConcurrentStt, patch);
    expect(merged).toHaveLength(2);
    expect(merged[0].summary).toBe('예산 2억 보류 확정');
    expect(merged[1].id).toBe('mi-live-arrived-during-llm');
  });
});

describe('Live demo regressions: fragments, duplicates, renames, pinned steering', () => {
  const NO_LLM = { hasAssemblyAi: false, hasOpenAi: false, hasOpenRouter: false };

  function makeItem(
    id: string,
    timestampSec: number,
    summary: string,
    extra: Partial<StructuredMinutesItem> = {},
  ): StructuredMinutesItem {
    return {
      id,
      agenda: '추가 질의',
      kind: 'point',
      summary,
      speakers: ['화자 1'],
      timestampSec,
      rawEvidence: `evidence-${id}`,
      provenance: 'ai',
      updatedAtMs: 1000,
      ...extra,
    };
  }

  function steer(
    instruction: string,
    currentItems: StructuredMinutesItem[],
    targetItemId?: string | null,
  ) {
    return applySteeringChatInstruction({
      instruction,
      currentItems,
      recentUtterances: [],
      currentAgenda: '추가 질의',
      elapsedSec: 60,
      speakers: SPEAKERS,
      glossary: [],
      settings: DEFAULT_SETTINGS,
      proxy: NO_LLM,
      targetItemId,
    });
  }

  afterEach(() => vi.unstubAllGlobals());

  it('skips pure fillers and merges short same-speaker turns into AI drafts only', () => {
    const synth = (currentItems: StructuredMinutesItem[], newUtterances: TranscriptUtterance[]) =>
      synthesizeMinutesOffline({
        currentItems,
        newUtterances,
        currentAgenda: '추가 질의',
        speakers: SPEAKERS,
        glossary: [],
      });

    const items = synth([], [
      makeUtt('u1', 8, '네.'),
      makeUtt('u2', 10, '그냥 그...'),
      makeUtt('u3', 12, '그 사건만 아니었고.'),
      makeUtt('u4', 15, '당시 상황 전반을 설명드린 것입니다.'),
      makeUtt('u5', 16, '어.'),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0].summary).toBe('그 사건만 아니었고. 당시 상황 전반을 설명드린 것입니다.');
    expect(items[0].rawEvidence.split('\n')).toHaveLength(2);

    const long = makeItem('mi-long', 20, '참고인은 당시 상황을 순서대로 설명함. '.repeat(6).trim(), {
      provenance: 'verified',
    });
    // A proofread bullet is final: new speech starts a fresh draft instead of reverting it to 'ai'
    const extended = synth([long], [makeUtt('u6', 30, '그 사건만 아니었고.')]);
    expect(extended).toHaveLength(2);
    expect(extended[0].provenance).toBe('verified');
    const draft = { ...long, provenance: 'ai' as const, summary: '참고인은 당시 상황을 설명함.' };
    expect(synth([draft], [makeUtt('u7', 30, '그 사건만 아니었고.')])).toHaveLength(1);
    expect(synth([draft], [makeUtt('u7', 60, '그 사건만 아니었고.')])).toHaveLength(2);
    expect(synth([{ ...long, provenance: 'human' }], [makeUtt('u8', 30, '그 사건만 아니었고.')])).toHaveLength(2);
  });

  it('collapses adjacent duplicate AI bullets but keeps human ink and differing facts', () => {
    const dup = '참고인 발언의 구체적인 맥락과 의도를 파악하기 위한 추가 질의 진행 중.';
    const near = '참고인 발언의 구체적 맥락과 의도를 파악하기 위한 추가 질의 진행 중';
    const merged = mergeBackgroundAgentItems(
      [makeItem('a', 23, dup)],
      [makeItem('a', 23, dup), makeItem('b', 26, dup), makeItem('c', 29, near, { speakers: ['화자 2'] })],
      2000,
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ id: 'a', timestampSec: 23, summary: dup, speakers: ['화자 1', '화자 2'] });
    expect(merged[0].rawEvidence).toBe('evidence-a\nevidence-b\nevidence-c');

    const distinct = [
      makeItem('q1', 10, '1분기 예산 집행 현황에 대한 상세 보고 진행'),
      makeItem('q2', 14, '2분기 예산 집행 현황에 대한 상세 보고 진행'),
      makeItem('h', 18, '2분기 예산 집행 현황에 대한 상세 보고 진행', { provenance: 'human' }),
    ];
    expect(mergeBackgroundAgentItems(distinct, [], 2000)).toEqual(distinct);
  });

  it('does not revert speech merged into an untouched bullet while a Steering call was in flight', () => {
    const snapshot = [makeItem('a', 10, '첫 발언'), makeItem('b', 20, '둘째 발언')];
    const latest = [snapshot[0], { ...snapshot[1], summary: '둘째 발언 이어진 내용', updatedAtMs: 1500 }];
    const merged = mergeSteeringPatch(latest, {
      items: [{ ...snapshot[0], summary: '고친 발언', provenance: 'human', updatedAtMs: 1400 }, snapshot[1]],
      deletedIds: [],
      newGlossaryRules: [],
      reply: '✓',
      affectedItemIds: ['a'],
    });
    expect(merged.map((i) => i.summary)).toEqual(['고친 발언', '둘째 발언 이어진 내용']);
  });

  it('parses speaker renames locally and applies them to past minutes', async () => {
    const items = [makeItem('a', 10, '질의', { speakers: ['화자 1', '화자 2'] }), makeItem('b', 20, '기타', { speakers: [] })];
    const patch = await steer('화자 1은 국회의원, 화자 2는 하니야', items);
    expect(patch.speakerRenames).toEqual([
      { from: '화자 1', to: '국회의원' },
      { from: '화자 2', to: '하니' },
    ]);
    expect(patch.items).toHaveLength(2);
    expect(patch.newGlossaryRules).toEqual([]);
    expect(patch.affectedItemIds).toEqual(['a']);

    const renamed = renameItemSpeakers(items, SPEAKERS, new Map([['sp-1', '국회의원'], ['sp-2', '하니']]));
    expect(renamed[0].speakers).toEqual(['국회의원', '하니']);
    expect(renamed[1]).toBe(items[1]);

    expect(parseSpeakerRenames('1번은 위원장', SPEAKERS)).toEqual([{ from: '화자 1', to: '위원장' }]);
    expect(parseSpeakerRenames('화자 2 하니로 바꿔줘', SPEAKERS)).toEqual([{ from: '화자 2', to: '하니' }]);
    expect(parseSpeakerRenames('화자 1은 국회의원이고 화자 2는 하니예요', SPEAKERS)).toEqual([
      { from: '화자 1', to: '국회의원' },
      { from: '화자 2', to: '하니' },
    ]);
    // Positional labels keep working after a cluster has a real name
    const named = [{ ...SPEAKERS[0], name: '국회의원', isNamed: true }, SPEAKERS[1]];
    expect(parseSpeakerRenames('화자 1은 위원장', named)).toEqual([{ from: '화자 1', to: '위원장' }]);
  });

  it('does not mistake ordinary instructions for speaker renames', () => {
    for (const text of [
      '1번은 보류로 바꿔줘',
      '1번 안건은 다음 주',
      '화자 1은 반대했어',
      '화자 1은 누구야',
      '화자 1은 화자 2야',
      '화자 9는 하니야',
      '높은 분을 마주쳤어요야',
    ]) {
      expect(parseSpeakerRenames(text, SPEAKERS), text).toBeNull();
    }
  });

  it('edits only the pinned item when targetItemId is given', async () => {
    const items = [
      makeItem('old', 10, '높은 분을 맞으셨어요, 예산 2억'),
      makeItem('new', 50, '다시 맞으셨어요, 예산 2억'),
    ];
    const typo = await steer('맞으셨어요 아니고 마주쳤어요야', items, 'old');
    expect(typo.affectedItemIds).toEqual(['old']);
    expect(typo.items[0]).toMatchObject({ summary: '높은 분을 마주쳤어요, 예산 2억', provenance: 'human' });
    expect(typo.items[1]).toBe(items[1]);
    expect(typo.newGlossaryRules).toEqual([{ wrong: '맞으셨어요', right: '마주쳤어요' }]);

    // A number corrected on one pinned bullet must not become a global replacement rule
    const amount = await steer('2억 -> 3억', items, 'old');
    expect(amount.items.map((i) => i.summary)).toEqual(['높은 분을 맞으셨어요, 예산 3억', items[1].summary]);
    expect(amount.newGlossaryRules).toEqual([]);

    const kind = await steer('할 일로 바꿔줘', items, 'old');
    expect(kind.items.map((i) => i.kind)).toEqual(['action', 'point']);
  });

  it('requests a diagram only when enabled with enough items, and folds duplicate new bullets', async () => {
    const bodies: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      const content = JSON.stringify({
        upsertItems: [
          { id: '', agenda: '추가 질의', kind: 'point', summary: '후속 조사 범위 논의' },
          { id: '', agenda: '추가 질의', kind: 'point', summary: '후속 조사 범위 논의.' },
        ],
        mermaid: '```mermaid\nflowchart LR\n  A[질의] --> B[증언]\n```',
      });
      return { ok: true, json: async () => ({ choices: [{ message: { content } }] }) };
    });
    const run = (currentItems: StructuredMinutesItem[], includeDiagram: boolean, text = '조사 범위를 논의합시다') =>
      runProofreaderAndSynthesizerAgent({
        currentItems,
        recentUtterances: [makeUtt('u1', 40, text)],
        currentAgenda: '추가 질의',
        speakers: SPEAKERS,
        glossary: [],
        settings: DEFAULT_SETTINGS,
        proxy: { ...NO_LLM, hasOpenRouter: true },
        includeDiagram,
      });
    const three = [makeItem('a', 10, '인사 문제'), makeItem('b', 20, '회사 대응'), makeItem('c', 30, '제도 개선')];

    const withDiagram = await run(three, true);
    expect(withDiagram?.mermaid).toBe('flowchart LR\n  A[질의] --> B[증언]');
    expect(withDiagram?.items).toHaveLength(4);
    expect((await run(three, false))?.mermaid).toBeUndefined();
    expect((await run(three.slice(0, 2), true))?.mermaid).toBeUndefined();
    expect(bodies.map((b) => b.includes('CURRENT_DIAGRAM'))).toEqual([true, false, false]);

    expect(await run(three, true, '그냥 그...')).toBeNull();
    expect(bodies).toHaveLength(3);
  });

  it('keeps a question and its answer from different speakers as separate bullets', () => {
    const items = synthesizeMinutesOffline({
      currentItems: [],
      newUtterances: [
        makeUtt('q', 10, '그 내용이 라이브 방송에서 밝힌 내용입니까?', 0.9, 'sp-1'),
        makeUtt('a', 14, '네, 아까 말씀드린 내용이 그대로입니다.', 0.9, 'sp-2'),
      ],
      currentAgenda: '추가 질의',
      speakers: SPEAKERS,
      glossary: [],
    });
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.speakers)).toEqual([['화자 1'], ['화자 2']]);
  });
});

describe('LLM gateway compatibility (myproxy)', () => {
  it('routes through the server proxy without OpenRouter-only fields when myproxy is available', () => {
    const llm = resolveLlmEndpoint(DEFAULT_SETTINGS, {
      hasAssemblyAi: false,
      hasOpenAi: true,
      hasOpenRouter: true,
      hasMyProxy: true,
    });
    expect(llm.endpoint).toBe('/api/llm/chat');
    const body = JSON.parse(llmJsonRequestBody(llm, { temperature: 0, messages: [] }));
    expect(body).not.toHaveProperty('response_format');
    expect(body).not.toHaveProperty('reasoning');
    expect(body).not.toHaveProperty('provider');
  });

  it('parses fenced or prose-wrapped JSON from gateway models', () => {
    expect(parseLlmJson<{ a: number }>('```json\n{"a": 1}\n```').a).toBe(1);
    expect(parseLlmJson<{ a: number }>('Here you go:\n{"a": 2}\nThanks').a).toBe(2);
    expect(() => parseLlmJson('no json here')).toThrow();
  });

  it('never pastes an LLM-only command into the minutes when no LLM is reachable', async () => {
    const items = [
      {
        id: 'mi-1',
        agenda: '추가 질의',
        kind: 'point' as const,
        summary: '참고인이 라이브 방송에서 밝힌 내용을 확인함',
        speakers: ['화자 1'],
        timestampSec: 10,
        rawEvidence: '...',
        provenance: 'ai' as const,
        updatedAtMs: 1,
      },
    ];
    const patch = await applySteeringChatInstruction({
      instruction: '지금까지 논의된 핵심 흐름을 Mermaid 구조도로 그려줘',
      currentItems: items,
      recentUtterances: [],
      currentAgenda: '추가 질의',
      elapsedSec: 30,
      speakers: SPEAKERS,
      glossary: [],
      settings: DEFAULT_SETTINGS,
      proxy: { hasAssemblyAi: false, hasOpenAi: false, hasOpenRouter: false },
    });
    expect(patch.items).toEqual(items);
    expect(patch.affectedItemIds).toEqual([]);
    expect(patch.reply).toContain('LLM');
  });

  it('refuses an LLM implicit correction that replaces a phonetically unrelated span', async () => {
    const items = [
      {
        id: 'mi-1',
        agenda: '추가 질의',
        kind: 'point' as const,
        summary: '아까 그 내용이 그 내용입니까?',
        speakers: ['국회의원'],
        timestampSec: 15,
        rawEvidence: '...',
        provenance: 'ai' as const,
        updatedAtMs: 1,
      },
    ];
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                upsertItems: [{ id: 'mi-1', kind: 'point', summary: '아까 그 높은 분을 마주쳤어요야 그 내용입니까?' }],
                glossaryFixes: [{ wrong: '내용이', right: '높은 분을 마주쳤어요야' }],
                reply: "✓'내용이' → '높은 분을 마주쳤어요야' 수정 완료",
              }),
            },
          },
        ],
      }),
    }));
    const patch = await applySteeringChatInstruction({
      instruction: '높은 분을 마주쳤어요야',
      currentItems: items,
      recentUtterances: [],
      currentAgenda: '추가 질의',
      elapsedSec: 30,
      speakers: SPEAKERS,
      glossary: [],
      settings: DEFAULT_SETTINGS,
      proxy: { hasAssemblyAi: false, hasOpenAi: false, hasOpenRouter: false, hasMyProxy: true },
    });
    expect(patch.items[0].summary).toBe('아까 그 내용이 그 내용입니까?');
    expect(patch.newGlossaryRules).toEqual([]);
    expect(patch.reply).toContain('찾지 못했습니다');
  });

  it('applies only the sound-alike pair of a bare correction, never the model rewrite', async () => {
    const testimony = '그 사건만 아니었고, 어떤 높은 볼에 많이 맞으셨어요. 한 몇 번 정도?';
    const items = [
      {
        id: 'mi-1',
        agenda: '증언',
        kind: 'point' as const,
        summary: testimony,
        speakers: ['하니'],
        timestampSec: 28,
        rawEvidence: '...',
        provenance: 'ai' as const,
        updatedAtMs: 1,
      },
    ];
    vi.stubGlobal('fetch', async () => ({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                upsertItems: [{ id: 'mi-1', kind: 'decision', summary: '하니가 높은 분을 마주쳤다고 높은 분을 마주쳤다고 증언' }],
                glossaryFixes: [{ wrong: '높은 볼에 많이 맞으셨어요', right: '높은 분을 마주쳤어요' }],
              }),
            },
          },
        ],
      }),
    }));
    const patch = await applySteeringChatInstruction({
      instruction: '높은 분을 마주쳤어요야',
      currentItems: items,
      recentUtterances: [],
      currentAgenda: '증언',
      elapsedSec: 40,
      speakers: SPEAKERS,
      glossary: [],
      settings: DEFAULT_SETTINGS,
      proxy: { hasAssemblyAi: false, hasOpenAi: false, hasOpenRouter: false, hasMyProxy: true },
    });
    expect(patch.items[0].summary).toBe('그 사건만 아니었고, 어떤 높은 분을 마주쳤어요. 한 몇 번 정도?');
    expect(patch.items[0].kind).toBe('point');
    expect(patch.items[0].provenance).toBe('human');
  });

  it('starts a fresh draft instead of appending raw speech onto a proofread bullet', () => {
    const verified = {
      id: 'mi-1',
      agenda: '증언',
      kind: 'point' as const,
      summary: '데뷔 초반부터 높은 분을 여러 번 마주쳤다고 증언',
      speakers: ['화자 1'],
      timestampSec: 28,
      rawEvidence: '...',
      provenance: 'verified' as const,
      proofreadNote: '맞으셨어요 → 마주쳤어요',
      updatedAtMs: 1,
    };
    const items = synthesizeMinutesOffline({
      currentItems: [verified],
      newUtterances: [makeUtt('u2', 33, '한 몇 번 정도?', 0.9, 'sp-1')],
      currentAgenda: '증언',
      speakers: SPEAKERS,
      glossary: [],
    });
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual(verified);
  });
});

describe('pending bare corrections', () => {
  const bullet = (id: string, summary: string, updatedAtMs: number): StructuredMinutesItem => ({
    id,
    agenda: '주요 논의',
    kind: 'point',
    summary,
    speakers: ['화자 1'],
    timestampSec: 0,
    rawEvidence: summary,
    provenance: 'ai',
    updatedAtMs,
  });
  const pending = [createPendingCorrection('높은 분을 마주쳤어요야', 1_000)];
  const older = bullet('old', '높은 불에 많이 맞으셨어요', 500);

  it('waits for new speech and never rewrites bullets that predate the instruction', () => {
    const res = applyPendingCorrections(pending, [older], undefined, 2_000);
    expect(res.patches).toEqual([]);
    expect(res.remaining).toEqual(pending);
  });

  it('applies to the phrase once it lands, and only there', () => {
    const fresh = bullet('new', '높은 불에 많이 맞으셨어요', 3_000);
    const res = applyPendingCorrections(pending, [older, fresh], undefined, 3_000);
    expect(res.patches.flatMap((p) => p.affectedItemIds)).toEqual(['new']);
    expect(res.patches[0].items[0].summary).toContain('높은 분을 마주쳤어요');
    expect(res.patches[0].items[0].provenance).toBe('human');
    expect(res.remaining).toEqual([]);
  });

  it('drops the request when the speech arrives already correct or too late', () => {
    const right = bullet('new', '복도에서 높은 분을 마주쳤어요', 3_000);
    expect(applyPendingCorrections(pending, [right], undefined, 3_000)).toEqual({ patches: [], remaining: [] });
    expect(applyPendingCorrections(pending, [older], undefined, 60_000)).toEqual({ patches: [], remaining: [] });
  });
});

describe('speaker prefix in model bullets', () => {
  const speakers = [{ id: 's1', key: 1, name: '국회의원', isNamed: true }];

  it('drops a prefix that repeats the speaker tag and keeps other colons', () => {
    expect(stripSpeakerPrefix('국회의원: 보충 여부 질의', speakers)).toBe('보충 여부 질의');
    expect(stripSpeakerPrefix('화자 2 · 국회의원: 질의', speakers)).toBe('질의');
    expect(stripSpeakerPrefix('참고인: 방송에서 언급', speakers)).toBe('참고인: 방송에서 언급');
    expect(stripSpeakerPrefix('일정은 10:30 시작', speakers)).toBe('일정은 10:30 시작');
  });
});
