import { describe, expect, it } from 'vitest';
import {
  applySteeringChatInstruction,
  exportStructuredMinutesMarkdown,
  mergeBackgroundAgentItems,
  mergeSteeringPatch,
  synthesizeMinutesOffline,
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
import { buildFocusQuestionFromAnomaly, refineSpokenKoreanOffline } from './minutesRefiner';
import { buildRankedWrapUpQueue } from './verifyGate';
import { resolveSttRoute } from '../services/sttRouter';
import { DEFAULT_SETTINGS } from '../services/storage';
import type { MinutesBlock, SpeakerCluster, TranscriptUtterance } from '../types/meeting';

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
