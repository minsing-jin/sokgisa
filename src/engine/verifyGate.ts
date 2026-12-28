import type {
  MinutesBlock,
  SpeakerCluster,
  VerifyCard,
} from '../types/meeting';
import { formatTime } from '../types/meeting';

/**
 * Builds the ranked 60-second wrap-up queue capped at 7 highest-impact items.
 * Works BOTH when the stenographer steered actively AND when they pressed ZERO
 * keys (Zero-HITL fallback!).
 *
 * Union of:
 *   1) ⚑ Space flags (backdated T-8s)
 *   2) ▯ Audio-energy gap markers (distant/missed voice)
 *   3) Pending off-screen LLM revision proposals
 *   4) Highest-impact unverified decisions / numbers / low-confidence bullets
 *   5) Unresolved generic speaker clusters ("화자 1", "화자 2")
 */
export function buildRankedWrapUpQueue(
  blocks: MinutesBlock[],
  speakers: SpeakerCluster[],
  maxItems = 7,
): VerifyCard[] {
  const candidates: VerifyCard[] = [];
  const activeBlocks = blocks.filter((b) => !b.pruned);

  for (const b of activeBlocks) {
    if (b.provenance === 'human' && !b.flagged && !b.gapDetected) continue;

    if (b.flagged) {
      candidates.push({
        id: `vq-flag-${b.id}`,
        reason: 'flag',
        blockId: b.id,
        timestampSec: b.timestampSec,
        label: `플래그 · ${formatTime(b.timestampSec)}`,
        quote: b.text,
        draftText: b.text,
        finalText: b.text,
        impactScore: 120 + b.impactScore,
        status: 'pending',
        speakerId: b.speakerId,
      });
      continue;
    }

    if (b.gapDetected) {
      candidates.push({
        id: `vq-gap-${b.id}`,
        reason: 'gap',
        blockId: b.id,
        timestampSec: b.timestampSec,
        label: `누락 의심 · ${formatTime(b.timestampSec)}`,
        quote: b.text || '소리가 감지되었으나 전사가 비었습니다.',
        draftText: b.text,
        finalText: b.text,
        impactScore: 110,
        status: 'pending',
        speakerId: b.speakerId,
      });
      continue;
    }

    if (b.pendingRevision) {
      candidates.push({
        id: `vq-rev-${b.id}`,
        reason: 'revision',
        blockId: b.id,
        timestampSec: b.timestampSec,
        label: `다듬기 제안 · ${formatTime(b.timestampSec)}`,
        quote: b.text,
        draftText: b.pendingRevision,
        finalText: b.pendingRevision,
        impactScore: 85 + b.impactScore,
        status: 'pending',
        speakerId: b.speakerId,
      });
      continue;
    }

    if (b.provenance === 'ai' && (b.showAmberDot || b.impactScore >= 40 || b.confidence < 0.74)) {
      const hasDecision = b.flaggedSpans.some((s) => s.kind === 'decision');
      const hasNumber = b.flaggedSpans.some((s) => s.kind === 'number');
      const reason = hasDecision
        ? 'decision'
        : hasNumber
          ? 'number'
          : b.confidence < 0.74
            ? 'low-confidence'
            : 'entity';
      const labelHead =
        reason === 'decision'
          ? '결정 확인'
          : reason === 'number'
            ? '숫자·일정'
            : reason === 'low-confidence'
              ? '불명료 구간'
              : '고유명사';

      candidates.push({
        id: `vq-${reason}-${b.id}`,
        reason,
        blockId: b.id,
        timestampSec: b.timestampSec,
        label: `${labelHead} · ${formatTime(b.timestampSec)}`,
        quote: b.text,
        draftText: b.text,
        finalText: b.text,
        impactScore: b.impactScore + (b.showAmberDot ? 25 : 0),
        status: 'pending',
        speakerId: b.speakerId,
      });
    }
  }

  // Unresolved speaker cluster card (if >= 2 speakers appeared and any still has a default name)
  const usedSpeakerIds = new Set(activeBlocks.map((b) => b.speakerId));
  const activeSpeakers = speakers.filter((s) => usedSpeakerIds.has(s.id));
  if (activeSpeakers.length >= 2 && activeSpeakers.some((s) => !s.isNamed)) {
    candidates.push({
      id: 'vq-speakers',
      reason: 'speaker',
      timestampSec: activeBlocks[0]?.timestampSec ?? 0,
      label: `화자 ${activeSpeakers.length}명 이름 확인`,
      quote: activeSpeakers.map((s) => s.name).join(' · '),
      draftText: activeSpeakers.map((s) => s.name).join(', '),
      finalText: activeSpeakers.map((s) => s.name).join(', '),
      impactScore: 105,
      status: 'pending',
    });
  }

  return candidates
    .sort((a, b) => b.impactScore - a.impactScore)
    .slice(0, maxItems);
}
