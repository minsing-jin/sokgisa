import { useCallback, useEffect, useRef, useState } from 'react';
import { parseComposerInput, type ParsedCommand } from '../engine/composerParser';
import {
  addOrUpdateGlossaryRule,
  applyGlossaryToText,
  detectFlaggedSpans,
} from '../engine/glossary';
import {
  applyAmberDotBudget,
  applyGlossaryToBlocks,
  ingestUtteranceIntoBlocks,
  reassignSpeakerCluster,
  scoreBlockImpact,
} from '../engine/livingMinutes';
import { refineBlockWithLlm } from '../engine/minutesRefiner';
import { buildRankedWrapUpQueue } from '../engine/verifyGate';
import { LocalAudioSession } from '../services/audioRecorder';
import { finalizeMinutesWithOptionalLlm } from '../services/llmMinutes';
import {
  loadSavedGlossary,
  loadSettings,
  saveGlossary,
  saveSettings,
} from '../services/storage';
import {
  createSttAdapter,
  type DemoSegment,
  type SttAdapter,
} from '../services/sttAdapters';
import type {
  AppSettings,
  GlossaryEntry,
  LedgerItem,
  MeetingPhase,
  MinutesBlock,
  MinutesDocument,
  PreFlightConfig,
  SpeakerCluster,
  TranscriptUtterance,
  VerifyCard,
} from '../types/meeting';

declare global {
  interface Window {
    __sokgisaSeek?: (sec: number) => void;
  }
}

const DEFAULT_SPEAKERS: SpeakerCluster[] = [
  { id: 'sp-1', key: 1, name: '화자 1', isNamed: false },
  { id: 'sp-2', key: 2, name: '화자 2', isNamed: false },
  { id: 'sp-3', key: 3, name: '화자 3', isNamed: false },
  { id: 'sp-4', key: 4, name: '화자 4', isNamed: false },
];

interface UndoSnapshot {
  label: string;
  blocks: MinutesBlock[];
  ledger: LedgerItem[];
  speakers: SpeakerCluster[];
}

export function useMeetingSession() {
  const [phase, setPhase] = useState<MeetingPhase>('live');
  const [title, setTitle] = useState('회의록');
  const [settings, setSettingsState] = useState<AppSettings>(() => loadSettings());

  const [isRecording, setIsRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [statusMessage, setStatusMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [preflightOpen, setPreflightOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [speakers, setSpeakers] = useState<SpeakerCluster[]>(DEFAULT_SPEAKERS);
  const [activeSpeakerId, setActiveSpeakerId] = useState<string>('sp-1');
  const [agendas, setAgendas] = useState<string[]>(['주요 논의']);
  const [currentAgenda, setCurrentAgenda] = useState<string>('주요 논의');
  const [seenAgendas, setSeenAgendas] = useState<string[]>(['주요 논의']);

  const [utterances, setUtterances] = useState<TranscriptUtterance[]>([]);
  const [interimText, setInterimText] = useState('');
  const [blocks, setBlocks] = useState<MinutesBlock[]>([]);
  const [ledger, setLedger] = useState<LedgerItem[]>([]);
  const [glossary, setGlossary] = useState<GlossaryEntry[]>(() => loadSavedGlossary());

  const [composerOpen, setComposerOpen] = useState(false);
  const [composerText, setComposerText] = useState('');
  const [pendingDestructive, setPendingDestructive] = useState<
    Extract<ParsedCommand, { destructive: true }> | null
  >(null);
  const [undoToast, setUndoToast] = useState<UndoSnapshot | null>(null);
  const [highlightedBlockId, setHighlightedBlockId] = useState<string | null>(null);

  const [verifyCards, setVerifyCards] = useState<VerifyCard[]>([]);
  const [minutesDoc, setMinutesDoc] = useState<MinutesDocument | null>(null);
  const [isSynthesizing, setIsSynthesizing] = useState(false);
  const [playingAtSec, setPlayingAtSec] = useState<number | null>(null);

  const audioRef = useRef<LocalAudioSession | null>(null);
  const sttRef = useRef<SttAdapter | null>(null);
  const timerRef = useRef<number | null>(null);
  const undoTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const demoPlayTimerRef = useRef<number | null>(null);

  const elapsedRef = useRef(0);
  const glossaryRef = useRef(glossary);
  const activeSpeakerRef = useRef(activeSpeakerId);
  const agendaRef = useRef(currentAgenda);
  const blocksRef = useRef(blocks);
  const ledgerRef = useRef(ledger);
  const speakersRef = useRef(speakers);

  useEffect(() => { elapsedRef.current = elapsedSec; }, [elapsedSec]);
  useEffect(() => { glossaryRef.current = glossary; }, [glossary]);
  useEffect(() => { activeSpeakerRef.current = activeSpeakerId; }, [activeSpeakerId]);
  useEffect(() => { agendaRef.current = currentAgenda; }, [currentAgenda]);
  useEffect(() => { blocksRef.current = blocks; }, [blocks]);
  useEffect(() => { ledgerRef.current = ledger; }, [ledger]);
  useEffect(() => { speakersRef.current = speakers; }, [speakers]);

  useEffect(() => {
    return () => {
      sttRef.current?.stop();
      audioRef.current?.dispose();
      if (timerRef.current !== null) window.clearInterval(timerRef.current);
      if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      if (demoPlayTimerRef.current !== null) window.clearTimeout(demoPlayTimerRef.current);
    };
  }, []);

  const flashHighlight = useCallback((blockId: string) => {
    setHighlightedBlockId(blockId);
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => setHighlightedBlockId(null), 1200);
  }, []);

  const pushUndo = useCallback((label: string) => {
    setUndoToast({
      label,
      blocks: blocksRef.current,
      ledger: ledgerRef.current,
      speakers: speakersRef.current,
    });
    if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
    undoTimerRef.current = window.setTimeout(() => setUndoToast(null), 5000);
  }, []);

  const undoLastEdit = useCallback(() => {
    if (!undoToast) return;
    setBlocks(undoToast.blocks);
    setLedger(undoToast.ledger);
    setSpeakers(undoToast.speakers);
    setUndoToast(null);
  }, [undoToast]);

  const updateSettings = useCallback((patch: Partial<AppSettings>) => {
    setSettingsState((prev) => {
      const next = { ...prev, ...patch };
      saveSettings(next);
      return next;
    });
  }, []);

  /**
   * 20-second optional Pre-flight seeding: 1-paste attendees, agendas, and glossary.
   * Zero-HITL autonomy improves dramatically when roster + terms are seeded once.
   */
  const applyPreFlight = useCallback((cfg: PreFlightConfig) => {
    if (cfg.title.trim()) setTitle(cfg.title.trim());

    const attendeeNames = cfg.attendeesRaw
      .split(/[,\n·/]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 8);
    if (attendeeNames.length > 0) {
      const nextSpeakers: SpeakerCluster[] = attendeeNames.map((name, idx) => ({
        id: `sp-${idx + 1}`,
        key: idx + 1,
        name,
        isNamed: true,
      }));
      setSpeakers(nextSpeakers);
      setActiveSpeakerId(nextSpeakers[0].id);
    }

    const agendaList = cfg.agendasRaw
      .split(/[,\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (agendaList.length > 0) {
      setAgendas(agendaList);
      setCurrentAgenda(agendaList[0]);
      setSeenAgendas([agendaList[0]]);
    }

    const terms = cfg.glossaryRaw
      .split(/[,\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (terms.length > 0) {
      const seeded: GlossaryEntry[] = terms.map((pair, idx) => {
        const parts = pair.split(/->|→|:/).map((p) => p.trim());
        const wrong = parts.length >= 2 ? parts[0] : pair;
        const right = parts.length >= 2 ? parts[1] : pair;
        return {
          id: `gl-seed-${Date.now()}-${idx}`,
          wrong,
          right,
          appliedCount: 0,
          createdAt: Date.now(),
        };
      });
      setGlossary((prev) => {
        const merged = [...prev, ...seeded];
        saveGlossary(merged);
        return merged;
      });
    }

    setPreflightOpen(false);
  }, []);

  const switchAgenda = useCallback((agendaTitle: string) => {
    const clean = agendaTitle.trim();
    if (!clean) return;
    setCurrentAgenda(clean);
    setAgendas((prev) => (prev.includes(clean) ? prev : [...prev, clean]));
    setSeenAgendas((prev) => (prev.includes(clean) ? prev : [...prev, clean]));
    // Settle current forming block so the new agenda begins cleanly
    setBlocks((prev) => prev.map((b) => (b.status === 'forming' ? { ...b, status: 'settled' } : b)));
  }, []);

  const startMeeting = useCallback(async () => {
    setErrorMessage(null);
    setPhase('live');
    setMinutesDoc(null);
    setVerifyCards([]);
    setInterimText('');
    setPendingDestructive(null);

    if (!audioRef.current) {
      audioRef.current = new LocalAudioSession();
    }

    let stream: MediaStream | null = null;
    let demoSegments: DemoSegment[] | undefined;
    let startOffsetSec = 0;

    if (settings.provider === 'demo') {
      try {
        const res = await fetch('/demo/yt-x0VTr4UfcvU-3m.json');
        if (res.ok) {
          const data = (await res.json()) as {
            title?: string;
            audioUrl?: string;
            segments?: DemoSegment[];
          };
          if (Array.isArray(data.segments) && data.segments.length > 0) {
            demoSegments = data.segments;
            if (data.title) setTitle(data.title);
            const params = new URLSearchParams(window.location.search);
            const qStart = Number(params.get('start') ?? '0');
            if (Number.isFinite(qStart) && qStart > 0) startOffsetSec = qStart;
            if (data.audioUrl) {
              await audioRef.current.startExternalAudio(data.audioUrl, startOffsetSec);
            }
          }
        }
      } catch {
        // Fallback to built-in SOTA demo segments
      }
    } else {
      try {
        const captured = await audioRef.current.start({
          captureTabAudio: settings.captureTabAudio,
        });
        stream = captured.stream;
      } catch {
        setErrorMessage('마이크 권한을 허용해 주세요. 설정에서 데모 모드로 바로 체험할 수 있습니다.');
        return;
      }
    }

    setIsRecording(true);
    setElapsedSec(Math.floor(startOffsetSec));
    elapsedRef.current = startOffsetSec;

    if (timerRef.current !== null) window.clearInterval(timerRef.current);
    timerRef.current = window.setInterval(() => {
      const liveSec = audioRef.current?.hasAudio()
        ? audioRef.current.getElapsedSec()
        : elapsedRef.current + 0.25;
      elapsedRef.current = liveSec;
      setElapsedSec(Math.floor(liveSec));
    }, 250);

    window.__sokgisaSeek = (sec: number) => {
      audioRef.current?.seekExternalAudio(sec);
      elapsedRef.current = sec;
      setElapsedSec(Math.floor(sec));
    };

    const adapter = createSttAdapter(settings, stream, () => elapsedRef.current, demoSegments);
    sttRef.current = adapter;
    adapter.updateContextTerms(glossaryRef.current.map((g) => g.right));

    await adapter.start({
      onStatus: (msg) => setStatusMessage(msg),
      onError: (err) => setErrorMessage(err),
      onEvent: (ev) => {
        const applied = applyGlossaryToText(ev.text, glossaryRef.current);
        if (!ev.isFinal) {
          setInterimText(applied.text);
          return;
        }
        setInterimText('');

        const speakerList = speakersRef.current;
        const resolvedSpeakerId =
          ev.speakerKey && ev.speakerKey >= 1 && ev.speakerKey <= speakerList.length
            ? speakerList[ev.speakerKey - 1].id
            : activeSpeakerRef.current;

        if (resolvedSpeakerId !== activeSpeakerRef.current) {
          setActiveSpeakerId(resolvedSpeakerId);
        }

        const nextUtt: TranscriptUtterance = {
          id: `utt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          timestampSec: ev.timestampSec,
          endSec: ev.timestampSec + 4,
          rawText: ev.text,
          text: applied.text,
          speakerId: resolvedSpeakerId,
          confidence: ev.confidence,
          isFinal: true,
          flaggedSpans: detectFlaggedSpans(applied.text, ev.confidence, glossaryRef.current),
        };

        setUtterances((prev) => [...prev, nextUtt]);

        setBlocks((prevBlocks) => {
          const { blocks: nextBlocks, newLedgerItems, settledBlocks } = ingestUtteranceIntoBlocks({
            blocks: prevBlocks,
            utterance: nextUtt,
            currentAgenda: agendaRef.current,
            glossary: glossaryRef.current,
            durationSec: Math.max(120, elapsedRef.current),
          });
          if (newLedgerItems.length > 0) {
            setLedger((prevL) => {
              const existingIds = new Set(prevL.map((l) => l.id));
              const fresh = newLedgerItems.filter((item) => !existingIds.has(item.id));
              return fresh.length > 0 ? [...prevL, ...fresh] : prevL;
            });
          }
          if (settings.openaiApiKey.trim() && settledBlocks.length > 0) {
            const lockedFacts = nextBlocks
              .filter((b) => b.provenance === 'human')
              .map((b) => b.text);
            for (const sb of settledBlocks) {
              void refineBlockWithLlm({
                block: sb,
                agendaTitle: sb.agendaTitle,
                glossary: glossaryRef.current,
                lockedFacts,
                speakers: speakersRef.current,
                settings,
              }).then((proposal) => {
                if (!proposal) return;
                setBlocks((curr) =>
                  curr.map((b) =>
                    b.id === sb.id && b.provenance === 'ai'
                      ? { ...b, pendingRevision: proposal }
                      : b,
                  ),
                );
              });
            }
          }
          return nextBlocks;
        });
      },
    });
  }, [settings]);

  /**
   * Primary 0-word 1-keystroke primitive: `Space` drops a ⚑ flag backdated to T-8s
   * on the block nearest to that moment (or inserts a gap/flag marker if silent).
   */
  const flagMoment = useCallback(() => {
    const targetTs = Math.max(0, Math.floor(elapsedRef.current - 8));
    setBlocks((prev) => {
      let bestIdx = -1;
      let bestDist = Infinity;
      for (let i = prev.length - 1; i >= 0; i--) {
        if (prev[i].pruned) continue;
        const dist = Math.abs(prev[i].timestampSec - targetTs);
        if (dist < bestDist && dist <= 18) {
          bestDist = dist;
          bestIdx = i;
        }
      }
      if (bestIdx !== -1) {
        const next = [...prev];
        next[bestIdx] = { ...next[bestIdx], flagged: true };
        flashHighlight(next[bestIdx].id);
        return next;
      }
      // Silent / missed distant audio -> create explicit ⚑ gap block
      const gapBlock: MinutesBlock = {
        id: `blk-flag-${Date.now()}`,
        timestampSec: targetTs,
        endSec: targetTs + 4,
        speakerId: activeSpeakerRef.current,
        agendaTitle: agendaRef.current,
        rawText: '누락 · 말겹침 표시',
        text: '누락 · 말겹침 표시',
        status: 'settled',
        provenance: 'ai',
        confidence: 0.3,
        impactScore: 100,
        showAmberDot: true,
        flagged: true,
        gapDetected: true,
        sourceUtteranceIds: [],
        flaggedSpans: [],
      };
      flashHighlight(gapBlock.id);
      return [...prev, gapBlock];
    });
  }, [flashHighlight]);

  /**
   * 1-keystroke (`1..9`) speaker switch for the CURRENT live tail ONLY.
   * NEVER overwrites an already-settled or human-locked previous block!
   */
  const assignSpeakerByKey = useCallback(
    (keyNum: number) => {
      const targetSp = speakersRef.current.find((s) => s.key === keyNum);
      if (!targetSp) return;
      setActiveSpeakerId(targetSp.id);
      activeSpeakerRef.current = targetSp.id;

      const tail = [...blocksRef.current].reverse().find((b) => !b.pruned);
      if (
        tail &&
        tail.status === 'forming' &&
        tail.provenance === 'ai' &&
        elapsedRef.current - tail.timestampSec <= 4 &&
        tail.speakerId !== targetSp.id
      ) {
        setBlocks((prev) =>
          prev.map((b) => (b.id === tail.id ? { ...b, speakerId: targetSp.id } : b)),
        );
      }
    },
    [],
  );

  /**
   * Explicit 1-click inline speaker reassignment on any specific block in LivingSpine.
   */
  const reassignBlockSpeaker = useCallback(
    (blockId: string, newSpeakerId: string, propagateCluster = false) => {
      const targetSp = speakersRef.current.find((s) => s.id === newSpeakerId);
      if (!targetSp) return;
      pushUndo(`화자 → ${targetSp.name}`);
      setBlocks((prev) =>
        reassignSpeakerCluster(prev, blockId, newSpeakerId, propagateCluster),
      );
      flashHighlight(blockId);
    },
    [pushUndo, flashHighlight],
  );

  const renameSpeakerCluster = useCallback(
    (speakerId: string, newName: string) => {
      const trimmed = newName.trim();
      if (!trimmed) return;
      pushUndo(`화자 이름 → ${trimmed}`);
      setSpeakers((prev) =>
        prev.map((s) =>
          s.id === speakerId ? { ...s, name: trimmed, isNamed: true } : s,
        ),
      );
    },
    [pushUndo],
  );

  const applyDestructiveCommand = useCallback(
    (cmd: Extract<ParsedCommand, { destructive: true }>) => {
      if (cmd.kind === 'prune') {
        const candidates = [...blocksRef.current].reverse().filter((b) => !b.pruned);
        const match = cmd.query
          ? candidates.find((b) => b.text.includes(cmd.query))
          : candidates[0];
        if (match) {
          pushUndo('1개 블록 제외됨');
          setBlocks((prev) =>
            prev.map((b) => (b.id === match.id ? { ...b, pruned: true } : b)),
          );
          setLedger((prev) => prev.filter((l) => l.blockId !== match.id));
        }
      } else if (cmd.kind === 'flip-polarity') {
        const targetLedger = [...ledgerRef.current]
          .reverse()
          .find((l) => l.kind === 'decision');
        if (targetLedger) {
          pushUndo(`결정 → ${cmd.targetPolarity}`);
          const nextText = targetLedger.text.replace(
            /(확정|보류|취소)/g,
            cmd.targetPolarity,
          );
          const finalText =
            nextText === targetLedger.text
              ? `${targetLedger.text} (${cmd.targetPolarity})`
              : nextText;
          setLedger((prev) =>
            prev.map((l) =>
              l.id === targetLedger.id
                ? { ...l, text: finalText, provenance: 'human', confirmed: true }
                : l,
            ),
          );
          if (targetLedger.blockId) {
            setBlocks((prev) =>
              prev.map((b) =>
                b.id === targetLedger.blockId
                  ? { ...b, text: finalText, provenance: 'human', status: 'settled' }
                  : b,
              ),
            );
            flashHighlight(targetLedger.blockId);
          }
        }
      }
      setPendingDestructive(null);
      setComposerText('');
      setComposerOpen(false);
    },
    [pushUndo, flashHighlight],
  );

  const submitComposer = useCallback(
    (rawOverride?: string) => {
      const parsed = parseComposerInput(rawOverride ?? composerText);
      if (!parsed) {
        setComposerOpen(false);
        return;
      }

      // Destructive commands require 1-line preview confirmation
      if (parsed.destructive) {
        setPendingDestructive(parsed);
        return;
      }

      const now = elapsedRef.current;

      if (parsed.kind === 'agenda') {
        const isCont = seenAgendas.includes(parsed.agendaTitle);
        switchAgenda(parsed.agendaTitle);
        if (isCont) {
          setBlocks((prev) => {
            const copy = [...prev];
            if (copy.length > 0) {
              copy[copy.length - 1] = { ...copy[copy.length - 1], isAgendaContinuation: true };
            }
            return copy;
          });
        }
      } else if (parsed.kind === 'speaker') {
        let sp = speakersRef.current.find(
          (s) => s.name.toLowerCase() === parsed.speakerName.toLowerCase(),
        );
        if (!sp) {
          const unnamed = speakersRef.current.find((s) => !s.isNamed);
          if (unnamed) {
            renameSpeakerCluster(unnamed.id, parsed.speakerName);
            sp = { ...unnamed, name: parsed.speakerName, isNamed: true };
          } else {
            sp = {
              id: `sp-${speakersRef.current.length + 1}`,
              key: speakersRef.current.length + 1,
              name: parsed.speakerName,
              isNamed: true,
            };
            setSpeakers((prev) => [...prev, sp!]);
          }
        }
        setActiveSpeakerId(sp.id);

        if (parsed.factText) {
          const ts = Math.max(0, Math.floor(now - parsed.backdateSec));
          const blk: MinutesBlock = {
            id: `blk-h-${Date.now()}`,
            timestampSec: ts,
            endSec: ts + 4,
            speakerId: sp.id,
            agendaTitle: agendaRef.current,
            rawText: parsed.factText,
            text: parsed.factText,
            status: 'settled',
            provenance: 'human',
            confidence: 1,
            impactScore: scoreBlockImpact(parsed.factText, 1) + 40,
            showAmberDot: false,
            sourceUtteranceIds: [],
            flaggedSpans: [],
          };
          setBlocks((prev) => [
            ...prev.map((b) => (b.status === 'forming' ? { ...b, status: 'settled' as const } : b)),
            blk,
          ]);
          flashHighlight(blk.id);
        } else {
          // Reassign latest turn to this speaker
          const latest = [...blocksRef.current].reverse().find((b) => !b.pruned);
          if (latest) {
            setBlocks((prev) => reassignSpeakerCluster(prev, latest.id, sp!.id, false));
            flashHighlight(latest.id);
          }
        }
      } else if (parsed.kind === 'decision') {
        const ts = Math.max(0, Math.floor(now - parsed.backdateSec));
        const blkId = `blk-dec-${Date.now()}`;
        const blk: MinutesBlock = {
          id: blkId,
          timestampSec: ts,
          endSec: ts + 4,
          speakerId: activeSpeakerRef.current,
          agendaTitle: agendaRef.current,
          rawText: parsed.text,
          text: parsed.text,
          status: 'settled',
          provenance: 'human',
          confidence: 1,
          impactScore: 100,
          showAmberDot: false,
          sourceUtteranceIds: [],
          flaggedSpans: [],
        };
        setBlocks((prev) => [
          ...prev.map((b) => (b.status === 'forming' ? { ...b, status: 'settled' as const } : b)),
          blk,
        ]);
        setLedger((prev) => [
          ...prev,
          {
            id: `ldg-h-${Date.now()}`,
            kind: 'decision',
            text: parsed.text,
            timestampSec: ts,
            blockId: blkId,
            speakerId: activeSpeakerRef.current,
            provenance: 'human',
            confirmed: true,
          },
        ]);
        flashHighlight(blkId);
      } else if (parsed.kind === 'todo') {
        const ts = Math.max(0, Math.floor(now - parsed.backdateSec));
        const ownerSp = parsed.owner
          ? speakersRef.current.find((s) => s.name === parsed.owner)
          : undefined;
        const spId = ownerSp?.id ?? activeSpeakerRef.current;
        const blkId = `blk-todo-${Date.now()}`;
        const blk: MinutesBlock = {
          id: blkId,
          timestampSec: ts,
          endSec: ts + 4,
          speakerId: spId,
          agendaTitle: agendaRef.current,
          rawText: parsed.text,
          text: parsed.text,
          status: 'settled',
          provenance: 'human',
          confidence: 1,
          impactScore: 90,
          showAmberDot: false,
          sourceUtteranceIds: [],
          flaggedSpans: [],
        };
        setBlocks((prev) => [
          ...prev.map((b) => (b.status === 'forming' ? { ...b, status: 'settled' as const } : b)),
          blk,
        ]);
        setLedger((prev) => [
          ...prev,
          {
            id: `ldg-a-${Date.now()}`,
            kind: 'action',
            text: parsed.text,
            timestampSec: ts,
            blockId: blkId,
            speakerId: spId,
            provenance: 'human',
            confirmed: true,
          },
        ]);
        flashHighlight(blkId);
      } else if (parsed.kind === 'term') {
        const res = addOrUpdateGlossaryRule(glossaryRef.current, utterances, parsed.heard, parsed.fixed);
        if (res.glossary !== glossaryRef.current) {
          pushUndo(`${parsed.heard} → ${parsed.fixed}`);
          setGlossary(res.glossary);
          saveGlossary(res.glossary);
          setUtterances(res.utterances);
          setBlocks((prev) => applyGlossaryToBlocks(prev, res.glossary));
          sttRef.current?.updateContextTerms(res.glossary.map((g) => g.right));
        }
      } else if (parsed.kind === 'fact') {
        const ts = Math.max(0, Math.floor(now - parsed.backdateSec));
        const blkId = `blk-h-${Date.now()}`;
        const blk: MinutesBlock = {
          id: blkId,
          timestampSec: ts,
          endSec: ts + 4,
          speakerId: activeSpeakerRef.current,
          agendaTitle: agendaRef.current,
          rawText: parsed.text,
          text: parsed.text,
          status: 'settled',
          provenance: 'human',
          confidence: 1,
          impactScore: scoreBlockImpact(parsed.text, 1) + 40,
          showAmberDot: false,
          sourceUtteranceIds: [],
          flaggedSpans: [],
        };
        setBlocks((prev) =>
          applyAmberDotBudget(
            [
              ...prev.map((b) =>
                b.status === 'forming' ? { ...b, status: 'settled' as const } : b,
              ),
              blk,
            ],
            Math.max(120, now),
          ),
        );
        flashHighlight(blkId);
      }

      setComposerText('');
      setComposerOpen(false);
    },
    [composerText, seenAgendas, switchAgenda, renameSpeakerCluster, flashHighlight, utterances, pushUndo],
  );

  const applyGlossaryFix = useCallback(
    (wrong: string, right: string): number => {
      const res = addOrUpdateGlossaryRule(glossaryRef.current, utterances, wrong, right);
      if (res.glossary === glossaryRef.current) return 0;
      pushUndo(`${wrong} → ${right}`);
      setGlossary(res.glossary);
      saveGlossary(res.glossary);
      setUtterances(res.utterances);
      setBlocks((prev) => applyGlossaryToBlocks(prev, res.glossary));
      setLedger((prev) =>
        prev.map((l) =>
          l.provenance === 'human'
            ? l
            : { ...l, text: applyGlossaryToText(l.text, res.glossary).text },
        ),
      );
      sttRef.current?.updateContextTerms(res.glossary.map((g) => g.right));
      return res.retroactiveCount;
    },
    [utterances, pushUndo],
  );

  const editBlockInline = useCallback(
    (blockId: string, nextText: string) => {
      const clean = nextText.trim();
      if (!clean) return;
      pushUndo('문장 수정됨');
      setBlocks((prev) =>
        prev.map((b) =>
          b.id === blockId
            ? {
                ...b,
                text: clean,
                provenance: 'human',
                showAmberDot: false,
                flagged: false,
                pendingRevision: undefined,
                revisedOnce: true,
              }
            : b,
        ),
      );
      flashHighlight(blockId);
    },
    [pushUndo, flashHighlight],
  );

  const acceptPendingRevision = useCallback(
    (blockId: string) => {
      pushUndo('다듬기 반영');
      setBlocks((prev) =>
        prev.map((b) =>
          b.id === blockId && b.pendingRevision
            ? {
                ...b,
                text: b.pendingRevision,
                pendingRevision: undefined,
                revisedOnce: true,
                provenance: 'verified',
              }
            : b,
        ),
      );
      flashHighlight(blockId);
    },
    [pushUndo, flashHighlight],
  );

  const playSnippetAt = useCallback(async (timestampSec: number) => {
    if (demoPlayTimerRef.current !== null) {
      window.clearTimeout(demoPlayTimerRef.current);
      demoPlayTimerRef.current = null;
    }
    setPlayingAtSec(timestampSec);
    if (audioRef.current?.hasAudio()) {
      const played = await audioRef.current.playSnippet(timestampSec, 4, () => {
        setPlayingAtSec(null);
      });
      if (played) return;
    }
    demoPlayTimerRef.current = window.setTimeout(() => setPlayingAtSec(null), 2400);
  }, []);

  const stopMeetingToVerify = useCallback(async () => {
    sttRef.current?.stop();
    sttRef.current = null;
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (audioRef.current?.hasAudio()) {
      await audioRef.current.stop();
    }
    setIsRecording(false);
    setInterimText('');
    setDrawerOpen(false);
    setSettingsOpen(false);
    setComposerOpen(false);
    setPendingDestructive(null);

    const settled = blocksRef.current.map((b) =>
      b.status === 'forming' ? { ...b, status: 'settled' as const } : b,
    );
    setBlocks(settled);

    const queue = buildRankedWrapUpQueue(settled, speakersRef.current, 7);
    setVerifyCards(queue);
    if (queue.length > 0) {
      setPhase('verify');
    } else {
      setIsSynthesizing(true);
      const { doc } = await finalizeMinutesWithOptionalLlm({
        title,
        durationSec: elapsedRef.current,
        blocks: settled,
        ledger: ledgerRef.current,
        verifyCards: [],
        glossary: glossaryRef.current,
        speakers: speakersRef.current,
        settings,
      });
      setMinutesDoc(doc);
      setIsSynthesizing(false);
      setPhase('minutes');
    }
  }, [title, settings]);

  const finalizeMinutes = useCallback(async () => {
    setIsSynthesizing(true);
    const { doc, enhancedByLlm } = await finalizeMinutesWithOptionalLlm({
      title,
      durationSec: elapsedRef.current,
      blocks: blocksRef.current,
      ledger: ledgerRef.current,
      verifyCards,
      glossary: glossaryRef.current,
      speakers: speakersRef.current,
      settings,
    });
    setMinutesDoc(doc);
    setIsSynthesizing(false);
    setStatusMessage(enhancedByLlm ? 'LLM 보조 정리 완료 (확정 사실 불변)' : '회의록 완성');
    setPhase('minutes');
  }, [title, verifyCards, settings]);

  const confirmVerifyCard = useCallback((id: string, editedText?: string) => {
    setVerifyCards((prev) =>
      prev.map((c) => {
        if (c.id !== id) return c;
        const nextText = (editedText ?? c.finalText).trim() || c.finalText;
        return {
          ...c,
          finalText: nextText,
          status: editedText && editedText.trim() !== c.quote ? 'edited' : 'confirmed',
        };
      }),
    );
  }, []);

  const dismissVerifyCard = useCallback((id: string) => {
    setVerifyCards((prev) =>
      prev.map((c) => (c.id === id ? { ...c, status: 'skipped' } : c)),
    );
  }, []);

  const resetMeeting = useCallback(() => {
    sttRef.current?.stop();
    audioRef.current?.dispose();
    if (timerRef.current !== null) window.clearInterval(timerRef.current);
    setIsRecording(false);
    setElapsedSec(0);
    setUtterances([]);
    setInterimText('');
    setBlocks([]);
    setLedger([]);
    setVerifyCards([]);
    setMinutesDoc(null);
    setErrorMessage(null);
    setComposerText('');
    setComposerOpen(false);
    setPendingDestructive(null);
    setPhase('live');
  }, []);

  return {
    phase,
    setPhase,
    title,
    setTitle,
    settings,
    updateSettings,
    isRecording,
    elapsedSec,
    statusMessage,
    errorMessage,
    preflightOpen,
    setPreflightOpen,
    settingsOpen,
    setSettingsOpen,
    drawerOpen,
    setDrawerOpen,
    speakers,
    activeSpeakerId,
    setActiveSpeakerId,
    agendas,
    currentAgenda,
    switchAgenda,
    utterances,
    interimText,
    blocks,
    ledger,
    glossary,
    composerOpen,
    setComposerOpen,
    composerText,
    setComposerText,
    pendingDestructive,
    setPendingDestructive,
    undoToast,
    undoLastEdit,
    highlightedBlockId,
    verifyCards,
    minutesDoc,
    isSynthesizing,
    playingAtSec,
    applyPreFlight,
    startMeeting,
    stopMeetingToVerify,
    finalizeMinutes,
    flagMoment,
    assignSpeakerByKey,
    reassignBlockSpeaker,
    renameSpeakerCluster,
    submitComposer,
    applyDestructiveCommand,
    applyGlossaryFix,
    editBlockInline,
    acceptPendingRevision,
    playSnippetAt,
    confirmVerifyCard,
    dismissVerifyCard,
    resetMeeting,
  };
}
