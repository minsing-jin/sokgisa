import type { Provenance } from '../types/meeting';

export function ProvenanceGlyph({ provenance }: { provenance: Provenance }) {
  if (provenance === 'human') {
    return (
      <svg className="prov-svg" viewBox="0 0 8 8" aria-label="직접 기록">
        <title>직접 기록 (확정)</title>
        <circle cx="4" cy="4" r="3" fill="var(--accent)" />
      </svg>
    );
  }
  if (provenance === 'verified') {
    return (
      <svg className="prov-svg" viewBox="0 0 8 8" aria-label="검증 완료">
        <title>사실 확인 완료</title>
        <circle cx="4" cy="4" r="3" fill="none" stroke="var(--accent)" strokeWidth="1.25" />
        <path d="M4 1 A3 3 0 0 0 4 7 Z" fill="var(--accent)" />
      </svg>
    );
  }
  return (
    <svg className="prov-svg prov-ai" viewBox="0 0 8 8" aria-label="AI 초안">
      <title>AI 초안</title>
      <circle cx="4" cy="4" r="3" fill="none" stroke="var(--ghost)" strokeWidth="1.25" />
    </svg>
  );
}
