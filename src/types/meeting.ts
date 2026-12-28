export type MeetingPhase = 'live' | 'verify' | 'minutes';

export type SttProviderId =
  | 'auto'
  | 'assemblyai'
  | 'elevenlabs'
  | 'soniox'
  | 'deepgram'
  | 'openrouter'
  | 'openai'
  | 'whisperlivekit'
  | 'webspeech';
export type ConcreteSttProviderId = Exclude<SttProviderId, 'auto'>;

export type LanguageCode = 'auto' | 'ko' | 'en' | 'ja' | 'zh' | 'es' | 'de' | 'fr';

export type Provenance = 'ai' | 'verified' | 'human';

export interface SpeakerCluster {
  id: string;
  key: number; // 1..9
  name: string;
  isNamed: boolean;
  sampleTimestampSec?: number;
}

export interface FlaggedSpan {
  start: number;
  end: number;
  term: string;
  kind: 'glossary-fixed' | 'entity' | 'number' | 'decision' | 'low-confidence';
}

export interface TranscriptUtterance {
  id: string;
  timestampSec: number;
  endSec: number;
  rawText: string;
  text: string;
  speakerId: string;
  confidence: number;
  isFinal: boolean;
  providerId?: ConcreteSttProviderId;
  latencyMs?: number;
  flaggedSpans: FlaggedSpan[];
}

export type FocusQuestionKind = 'risk' | 'term' | 'who' | 'flag' | 'gap';

export interface FocusQuestion {
  id: string;
  kind: FocusQuestionKind;
  blockId: string;
  timestampSec: number;
  gist: string; // concise 2-6 char label in ledger
  targetSpan?: string; // word/phrase to swap if kind is term/risk
  options: Array<{ label: string; value: string }>;
  origin: 'ai' | 'human';
  createdAtMs: number;
  state: 'open' | 'resolved' | 'dismissed' | 'expired';
}

export interface MinutesBlock {
  id: string;
  timestampSec: number;
  endSec: number;
  speakerId: string;
  agendaTitle: string;
  isAgendaContinuation?: boolean;
  rawText: string;
  text: string;
  status: 'forming' | 'settled';
  provenance: Provenance; // ○ ai | ◐ verified | ● human (immutable)
  confidence: number;
  impactScore: number;
  showAmberDot: boolean;
  flagged?: boolean;
  gapDetected?: boolean;
  pruned?: boolean;
  pendingRevision?: string;
  revisedOnce?: boolean;
  sourceUtteranceIds: string[];
  flaggedSpans: FlaggedSpan[];
}

export interface LedgerItem {
  id: string;
  kind: 'decision' | 'action';
  text: string;
  timestampSec: number;
  blockId?: string;
  speakerId?: string;
  provenance: Provenance;
  confirmed: boolean;
}

export interface GlossaryEntry {
  id: string;
  wrong: string;
  right: string;
  appliedCount: number;
  createdAt: number;
}

export type VerifyReason =
  | 'flag'
  | 'gap'
  | 'decision'
  | 'number'
  | 'entity'
  | 'low-confidence'
  | 'speaker'
  | 'revision';

export interface VerifyCard {
  id: string;
  reason: VerifyReason;
  blockId?: string;
  timestampSec: number;
  label: string;
  quote: string;
  draftText: string;
  finalText: string;
  impactScore: number;
  status: 'pending' | 'confirmed' | 'edited' | 'skipped';
  speakerId?: string;
}

export interface PreFlightConfig {
  title: string;
  attendeesRaw: string;
  agendasRaw: string;
  glossaryRaw: string;
}

export interface AbProviderStats {
  providerId: ConcreteSttProviderId;
  utterances: number;
  avgConfidence: number;
  avgLatencyMs: number;
  lastSample: string;
}
export type MinutesItemKind = 'point' | 'decision' | 'action';

export interface StructuredMinutesItem {
  id: string;
  agenda: string;
  kind: MinutesItemKind;
  summary: string;
  speakers: string[];
  timestampSec: number;
  rawEvidence: string;
  provenance: Provenance; // ○ ai | ◐ verified/proofread | ● human-steered (immutable)
  proofreadNote?: string; // e.g. "맞으셨어요 → 마주쳤어요"
  updatedAtMs: number;
}

export interface SteeringMessage {
  id: string;
  role: 'user' | 'agent';
  text: string;
  timestampSec: number;
  affectedItemIds?: string[];
}

export interface LiveMinutesState {
  items: StructuredMinutesItem[];
  mermaid?: string;
  lastSyncedUtteranceCount: number;
}

export interface MinutesDocument {
  title: string;
  dateIso: string;
  durationSec: number;
  verifiedPercent: number;
  blocks: MinutesBlock[];
  structuredItems?: StructuredMinutesItem[];
  mermaid?: string;
  decisions: LedgerItem[];
  actions: LedgerItem[];
  byAgenda: Array<{ agendaTitle: string; blocks: MinutesBlock[] }>;
  glossary: GlossaryEntry[];
  speakers: SpeakerCluster[];
}
export interface AppSettings {
  provider: SttProviderId;
  shadowProvider: ConcreteSttProviderId | 'none'; // Optional live A/B test challenger
  language: LanguageCode;
  privacyMode: 'cloud' | 'local-only';
  assemblyAiApiKey: string;
  sonioxApiKey: string;
  elevenLabsApiKey: string;
  deepgramApiKey: string;
  openaiApiKey: string;
  openrouterApiKey: string;
  llmBaseUrl: string;
  llmModel: string;
  whisperLiveKitUrl: string;
  captureTabAudio: boolean;
}

export function formatTime(sec: number): string {
  const clamped = Math.max(0, Math.floor(sec));
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
