import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  applySteeringChatInstruction,
  mergeBackgroundAgentItems,
  mergeSteeringPatch,
  renameItemSpeakers,
  resolveSpeakerByLabel,
  runProofreaderAndSynthesizerAgent,
  synthesizeMinutesOffline,
  tryLocalTypoPatch,
  applyPendingCorrections,
  createPendingCorrection,
  isBareCorrection,
  type PendingCorrection,
} from '../engine/agenticMinutes';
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
import {
  analyzeBlockWithLlmCompanion,
  buildFocusQuestionFromAnomaly,
} from '../engine/minutesRefiner';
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
  ensureAccount,
  fetchBillingConfig,
  fetchQuota,
  getStoredAccountId,
  type BillingConfig,
  type QuotaStatus,
} from '../services/account';
import { createConcreteSttAdapter, type SttAdapter } from '../services/sttAdapters';
import {
  resolveSttRoute,
  type ServerProxyCapabilities,
} from '../services/sttRouter';
import type {
  AbProviderStats,
  AppSettings,
  ConcreteSttProviderId,
  FocusQuestion,
  GlossaryEntry,
  LedgerItem,
  MeetingPhase,
  MinutesBlock,
  MinutesDocument,
  PreFlightConfig,
  SpeakerCluster,
  SteeringMessage,
  StructuredMinutesItem,
  TranscriptUtterance,
  VerifyCard,
} from '../types/meeting';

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
  structuredItems: StructuredMinutesItem[];
  mermaid?: string;
}
export function useMeetingSession() {
  const [phase, setPhase] = useState<MeetingPhase>('live');
  const [title, setTitle] = useState('회의록');
  const [settings, setSettingsState] = useState<AppSettings>(() => loadSettings());
  const [proxyCaps, setProxyCaps] = useState<ServerProxyCapabilities>({
    hasAssemblyAi: false,
    hasOpenAi: false,
    hasOpenRouter: false,
  });
  const [quota, setQuota] = useState<QuotaStatus | null>(null);
  const [billing, setBilling] = useState<BillingConfig | null>(null);
  const [accountError, setAccountError] = useState<string | null>(null);

  const [isRecording, setIsRecording] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [statusMessage, setStatusMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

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
  const [structuredItems, setStructuredItems] = useState<StructuredMinutesItem[]>([]);
  const [mermaid, setMermaid] = useState<string | undefined>(undefined);
  const [steeringMessages, setSteeringMessages] = useState<SteeringMessage[]>([]);
  const [isSyncingAgent, setIsSyncingAgent] = useState(false);
  const [isSteeringBusy, setIsSteeringBusy] = useState(false);
  const [flashedIds, setFlashedIds] = useState<string[]>([]);
  const [steerOpen, setSteerOpen] = useState(true);
  const [pinnedItemId, setPinnedItemId] = useState<string | null>(null);
  const [autoDiagram, setAutoDiagram] = useState(false);

  const [focusQuestion, setFocusQuestion] = useState<FocusQuestion | null>(null);
  const [abStats, setAbStats] = useState<Record<string, AbProviderStats>>({});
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
  const shadowSttRef = useRef<SttAdapter | null>(null);
  const timerRef = useRef<number | null>(null);
  const fqTimerRef = useRef<number | null>(null);
  const undoTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const demoPlayTimerRef = useRef<number | null>(null);

  const elapsedRef = useRef(0);
  const glossaryRef = useRef(glossary);
  const activeSpeakerRef = useRef(activeSpeakerId);
  const agendaRef = useRef(currentAgenda);
  const blocksRef = useRef(blocks);
  const ledgerRef = useRef(ledger);
  const structuredItemsRef = useRef(structuredItems);
  const mermaidRef = useRef(mermaid);
  const utterancesRef = useRef(utterances);
  const pendingSynthRef = useRef<TranscriptUtterance[]>([]);
  const pendingCorrectionsRef = useRef<PendingCorrection[]>([]);
  const synthTimerRef = useRef<number | null>(null);
  const flashItemsTimerRef = useRef<number | null>(null);
  const steeringEpochRef = useRef(0);
  const rollingSttRef = useRef('');
  const proofreadAbortRef = useRef<AbortController | null>(null);
  const steeringQueueRef = useRef<Array<{ text: string; targetItemId: string | null }>>([]);
  const steeringRunningRef = useRef(false);
  const [steeringPendingCount, setSteeringPendingCount] = useState(0);
  const speakersRef = useRef(speakers);
  const proxyRef = useRef(proxyCaps);
  const pinnedItemIdRef = useRef(pinnedItemId);
  const autoDiagramRef = useRef(autoDiagram);

  useEffect(() => { elapsedRef.current = elapsedSec; }, [elapsedSec]);
  useEffect(() => { glossaryRef.current = glossary; }, [glossary]);
  useEffect(() => { activeSpeakerRef.current = activeSpeakerId; }, [activeSpeakerId]);
  useEffect(() => { agendaRef.current = currentAgenda; }, [currentAgenda]);
  useEffect(() => { blocksRef.current = blocks; }, [blocks]);
  useEffect(() => { ledgerRef.current = ledger; }, [ledger]);
  useEffect(() => { speakersRef.current = speakers; }, [speakers]);
  useEffect(() => { proxyRef.current = proxyCaps; }, [proxyCaps]);
  useEffect(() => { structuredItemsRef.current = structuredItems; }, [structuredItems]);
  useEffect(() => { mermaidRef.current = mermaid; }, [mermaid]);
  useEffect(() => { utterancesRef.current = utterances; }, [utterances]);
  useEffect(() => { pinnedItemIdRef.current = pinnedItemId; }, [pinnedItemId]);
  useEffect(() => { autoDiagramRef.current = autoDiagram; }, [autoDiagram]);

  // Discover server capabilities, then bootstrap the quota account when managed keys exist
  useEffect(() => {
    void (async () => {
      const data = (await fetch('/api/health')
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)) as Partial<ServerProxyCapabilities> | null;
      if (!data) return;
      const caps: ServerProxyCapabilities = {
        hasAssemblyAi: Boolean(data.hasAssemblyAi),
        hasOpenAi: Boolean(data.hasOpenAi),
        hasOpenRouter: Boolean(data.hasOpenRouter),
        hasMyProxy: Boolean(data.hasMyProxy),
        hasManagedStt: Boolean(data.hasManagedStt),
      };
      setProxyCaps(caps);
      if (!caps.hasManagedStt) return;
      setBilling(await fetchBillingConfig());
      const account = await ensureAccount();
      if ('error' in account) setAccountError(account.error);
      else setQuota(account.quota);
    })();
  }, []);

  const refreshQuota = useCallback(async () => {
    const id = getStoredAccountId();
    if (!id) return;
    const next = await fetchQuota(id);
    if (next) setQuota(next);
  }, []);

  // The chip counts down while the managed relay meters the live session
  useEffect(() => {
    if (!isRecording || !proxyCaps.hasManagedStt) return;
    const timer = window.setInterval(() => void refreshQuota(), 20_000);
    return () => window.clearInterval(timer);
  }, [isRecording, proxyCaps.hasManagedStt, refreshQuota]);

  useEffect(() => {
    return () => {
      sttRef.current?.stop();
      shadowSttRef.current?.stop();
      audioRef.current?.dispose();
      proofreadAbortRef.current?.abort();
      if (timerRef.current !== null) window.clearInterval(timerRef.current);
      if (fqTimerRef.current !== null) window.clearTimeout(fqTimerRef.current);
      if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      if (demoPlayTimerRef.current !== null) window.clearTimeout(demoPlayTimerRef.current);
      if (synthTimerRef.current !== null) window.clearTimeout(synthTimerRef.current);
      if (flashItemsTimerRef.current !== null) window.clearTimeout(flashItemsTimerRef.current);
    };
  }, []);

  const routeDecision = useMemo(
    () => resolveSttRoute(settings, proxyCaps),
    [settings, proxyCaps],
  );

  const flashHighlight = useCallback((blockId: string) => {
    setHighlightedBlockId(blockId);
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => setHighlightedBlockId(null), 1200);
  }, []);

  const flashItemIds = useCallback((ids: string[]) => {
    if (ids.length === 0) return;
    setFlashedIds(ids);
    if (flashItemsTimerRef.current !== null) window.clearTimeout(flashItemsTimerRef.current);
    flashItemsTimerRef.current = window.setTimeout(() => setFlashedIds([]), 1600);
  }, []);

  const pushUndo = useCallback((label: string) => {
    setUndoToast({
      label,
      blocks: blocksRef.current,
      ledger: ledgerRef.current,
      speakers: speakersRef.current,
      structuredItems: structuredItemsRef.current,
      mermaid: mermaidRef.current,
    });
    if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
    undoTimerRef.current = window.setTimeout(() => setUndoToast(null), 6000);
  }, []);

  /** Discards any in-flight Proofreader run so its stale snapshot cannot overwrite a human change. */
  const invalidateProofreader = useCallback(() => {
    steeringEpochRef.current += 1;
    proofreadAbortRef.current?.abort();
    proofreadAbortRef.current = null;
    setIsSyncingAgent(false);
  }, []);

  // Single-flight: new speech never aborts a running pass (slow LLMs would never finish);
  // turns that arrive meanwhile wait in pendingSynthRef and run right after it completes.
  const runProofreaderRef = useRef<() => void>(() => {});
  runProofreaderRef.current = () => {
    if (proofreadAbortRef.current) return;
    const batch = pendingSynthRef.current.splice(0, pendingSynthRef.current.length);
    if (batch.length === 0) return;
    const startedEpoch = steeringEpochRef.current;
    const startedAtMs = Date.now();
    const controller = new AbortController();
    proofreadAbortRef.current = controller;
    setIsSyncingAgent(true);
    void runProofreaderAndSynthesizerAgent({
      currentItems: structuredItemsRef.current,
      recentUtterances: batch,
      currentAgenda: agendaRef.current,
      speakers: speakersRef.current,
      glossary: glossaryRef.current,
      settings,
      proxy: proxyRef.current,
      signal: controller.signal,
      includeDiagram: autoDiagramRef.current,
      currentMermaid: mermaidRef.current,
    }).then((res) => {
      if (proofreadAbortRef.current !== controller) return; // invalidated by a human edit
      proofreadAbortRef.current = null;
      setIsSyncingAgent(false);
      if (res && startedEpoch === steeringEpochRef.current) {
        setStructuredItems((latest) => mergeBackgroundAgentItems(latest, res.items, startedAtMs));
        if (res.mermaid && autoDiagramRef.current) {
          mermaidRef.current = res.mermaid;
          setMermaid(res.mermaid);
        }
        if (res.newGlossaryRules.length > 0) {
          let curGlossary = glossaryRef.current;
          let curUtts = utterancesRef.current;
          for (const rule of res.newGlossaryRules) {
            const appliedRule = addOrUpdateGlossaryRule(curGlossary, curUtts, rule.wrong, rule.right);
            curGlossary = appliedRule.glossary;
            curUtts = appliedRule.utterances;
          }
          setGlossary(curGlossary);
          saveGlossary(curGlossary);
          setUtterances(curUtts);
          sttRef.current?.updateContextTerms(curGlossary.map((g) => g.right));
        }
      }
      if (pendingSynthRef.current.length > 0) runProofreaderRef.current();
    });
  };

  const undoLastEdit = useCallback(() => {
    if (!undoToast) return;
    invalidateProofreader();
    setBlocks(undoToast.blocks);
    setLedger(undoToast.ledger);
    setSpeakers(undoToast.speakers);
    setStructuredItems(undoToast.structuredItems);
    setMermaid(undoToast.mermaid);
    setUndoToast(null);
  }, [undoToast, invalidateProofreader]);

  const updateSettings = useCallback((patch: Partial<AppSettings>) => {
    setSettingsState((prev) => {
      const next = { ...prev, ...patch };
      saveSettings(next);
      return next;
    });
  }, []);

  const recordAbSample = useCallback(
    (providerId: ConcreteSttProviderId, confidence: number, latencyMs: number | undefined, text: string) => {
      setAbStats((prev) => {
        const cur = prev[providerId];
        const count = (cur?.utterances ?? 0) + 1;
        const avgConfidence = ((cur?.avgConfidence ?? 0) * (count - 1) + confidence) / count;
        const avgLatencyMs =
          latencyMs !== undefined
            ? ((cur?.avgLatencyMs ?? 0) * (count - 1) + latencyMs) / count
            : (cur?.avgLatencyMs ?? 0);
        return {
          ...prev,
          [providerId]: {
            providerId,
            utterances: count,
            avgConfidence: Math.round(avgConfidence * 100) / 100,
            avgLatencyMs: Math.round(avgLatencyMs),
            lastSample: text.slice(0, 64),
          },
        };
      });
    },
    [],
  );

  const openFocusQuestion = useCallback((q: FocusQuestion) => {
    setFocusQuestion(q);
    if (fqTimerRef.current !== null) window.clearTimeout(fqTimerRef.current);
    // 25s Focus TTL per DESIGN_SYSTEM.md §6.5
    fqTimerRef.current = window.setTimeout(() => {
      setFocusQuestion((curr) => (curr?.id === q.id ? null : curr));
    }, 25_000);
  }, []);

  const dismissFocusQuestion = useCallback(() => {
    if (fqTimerRef.current !== null) window.clearTimeout(fqTimerRef.current);
    setFocusQuestion(null);
  }, []);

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
        const parts = pair.split(/=|->|→|:/).map((p) => p.trim());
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
  }, []);

  const switchAgenda = useCallback((agendaTitle: string) => {
    const clean = agendaTitle.trim();
    if (!clean) return;
    setCurrentAgenda(clean);
    setAgendas((prev) => (prev.includes(clean) ? prev : [...prev, clean]));
    setSeenAgendas((prev) => (prev.includes(clean) ? prev : [...prev, clean]));
    setBlocks((prev) => prev.map((b) => (b.status === 'forming' ? { ...b, status: 'settled' } : b)));
  }, []);

  const runLiveCompanionOnBlock = useCallback(
    (settledBlock: MinutesBlock, snapshotBlocks: MinutesBlock[]) => {
      const lockedFacts = snapshotBlocks
        .filter((b) => b.provenance === 'human')
        .map((b) => b.text);
      void analyzeBlockWithLlmCompanion({
        block: settledBlock,
        recentBlocks: snapshotBlocks.slice(-4),
        agendaTitle: settledBlock.agendaTitle,
        glossary: glossaryRef.current,
        lockedFacts,
        speakers: speakersRef.current,
        settings,
        proxy: proxyRef.current,
      }).then((analysis) => {
        if (!analysis) return;

        // 1. Attach refined text as off-screen revision proposal (Stillness Law §6.4)
        if (analysis.refinedText && analysis.refinedText !== settledBlock.text) {
          setBlocks((curr) =>
            curr.map((b) =>
              b.id === settledBlock.id && b.provenance === 'ai'
                ? { ...b, pendingRevision: analysis.refinedText! }
                : b,
            ),
          );
        }

        // 2. Semantic ledger classification from real LLM
        if (analysis.ledgerKind !== 'none') {
          const summary = analysis.ledgerSummary || analysis.refinedText || settledBlock.text;
          setLedger((prevL) => {
            if (prevL.some((l) => l.blockId === settledBlock.id)) return prevL;
            return [
              ...prevL,
              {
                id: `ldg-llm-${settledBlock.id}`,
                kind: analysis.ledgerKind as 'decision' | 'action',
                text: summary,
                timestampSec: settledBlock.timestampSec,
                blockId: settledBlock.id,
                speakerId: settledBlock.speakerId,
                provenance: 'ai',
                confirmed: false,
              },
            ];
          });
        }

        // 3. Semantic ASR anomaly -> open Single Focus Question (1-keystroke digit fix!)
        if (analysis.anomaly) {
          openFocusQuestion(buildFocusQuestionFromAnomaly(settledBlock, analysis.anomaly));
        }
      });
    },
    [settings, openFocusQuestion],
  );

  const wireAndStartAdapters = useCallback(
    async (stream: MediaStream, startOffsetSec = 0) => {
      const route = resolveSttRoute(settings, proxyRef.current);
      setIsRecording(true);
      setElapsedSec(Math.floor(startOffsetSec));
      elapsedRef.current = startOffsetSec;
      setAbStats({});

      if (timerRef.current !== null) window.clearInterval(timerRef.current);
      timerRef.current = window.setInterval(() => {
        const liveSec = audioRef.current?.hasAudio()
          ? audioRef.current.getElapsedSec()
          : elapsedRef.current + 0.25;
        elapsedRef.current = liveSec;
        setElapsedSec(Math.floor(liveSec));
      }, 250);

      const primaryAdapter = createConcreteSttAdapter(
        route.primary,
        settings,
        stream,
        () => elapsedRef.current,
        proxyRef.current,
      );
      sttRef.current = primaryAdapter;
      primaryAdapter.updateContextTerms(glossaryRef.current.map((g) => g.right));

      await primaryAdapter.start({
        onStatus: (msg) => setStatusMessage(`${route.reason} · ${msg}`),
        onError: (err) => setErrorMessage(err),
        onEvent: (ev) => {
          const applied = applyGlossaryToText(ev.text, glossaryRef.current);
          if (!ev.isFinal) {
            const combined = rollingSttRef.current
              ? `${rollingSttRef.current} ${applied.text}`
              : applied.text;
            setInterimText(combined.length > 96 ? `…${combined.slice(-94).trimStart()}` : combined);
            return;
          }
          const nextRolling = rollingSttRef.current
            ? `${rollingSttRef.current} ${applied.text}`
            : applied.text;
          rollingSttRef.current = nextRolling.length > 64 ? nextRolling.slice(-64).replace(/^\S*\s+/, '') : nextRolling;
          setInterimText(rollingSttRef.current);
          recordAbSample(ev.providerId, ev.confidence, ev.latencyMs, applied.text);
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
            providerId: ev.providerId,
            latencyMs: ev.latencyMs,
            flaggedSpans: detectFlaggedSpans(applied.text, ev.confidence, glossaryRef.current),
          };

          setUtterances((prev) => [...prev, nextUtt]);
          pendingSynthRef.current.push(nextUtt);

          setStructuredItems((prevItems) =>
            synthesizeMinutesOffline({
              currentItems: prevItems,
              newUtterances: [nextUtt],
              currentAgenda: agendaRef.current,
              speakers: speakersRef.current,
              glossary: glossaryRef.current,
            }),
          );

          if (synthTimerRef.current !== null) window.clearTimeout(synthTimerRef.current);
          synthTimerRef.current = window.setTimeout(() => runProofreaderRef.current(), 700);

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
            for (const sb of settledBlocks) {
              runLiveCompanionOnBlock(sb, nextBlocks);
            }
            return nextBlocks;
          });
        },
      });

      // Optional A/B test shadow challenger running on the EXACT same live MediaStream!
      if (route.shadow) {
        const shadowAdapter = createConcreteSttAdapter(
          route.shadow,
          settings,
          stream,
          () => elapsedRef.current,
          proxyRef.current,
        );
        shadowSttRef.current = shadowAdapter;
        shadowAdapter.updateContextTerms(glossaryRef.current.map((g) => g.right));
        void shadowAdapter.start({
          onStatus: () => {},
          onError: () => {},
          onEvent: (ev) => {
            if (!ev.isFinal) return;
            recordAbSample(ev.providerId, ev.confidence, ev.latencyMs, ev.text);
          },
        });
      }
    },
    [settings, recordAbSample, runLiveCompanionOnBlock],
  );

  const startMeeting = useCallback(async () => {
    setErrorMessage(null);
    setPhase('live');
    setMinutesDoc(null);
    setVerifyCards([]);
    setInterimText('');
    setPendingDestructive(null);
    setFocusQuestion(null);

    if (!audioRef.current) audioRef.current = new LocalAudioSession();

    try {
      const captured = await audioRef.current.start({
        captureTabAudio: settings.captureTabAudio,
      });
      await wireAndStartAdapters(captured.stream, 0);
    } catch {
      setErrorMessage('마이크 권한을 허용하거나, 설정/준비 화면에서 실제 오디오 파일을 스트리밍해 테스트할 수 있습니다.');
    }
  }, [settings.captureTabAudio, wireAndStartAdapters]);

  /**
   * Streams any real local audio file (`.m4a`/`.mp3`/`.wav`) live into the
   * commercial SOTA STT router — ZERO pre-transcribed JSON, 100% blind!
   */
  const startMeetingFromAudioFile = useCallback(
    async (source: File | string, startSec = 0) => {
      setErrorMessage(null);
      setPhase('live');
      setMinutesDoc(null);
      setVerifyCards([]);
      setInterimText('');
      setPendingDestructive(null);
      setFocusQuestion(null);

      if (!audioRef.current) audioRef.current = new LocalAudioSession();
      if (source instanceof File) {
        setTitle((prev) => (prev.trim() === '' || prev === '회의록' ? source.name.replace(/\.[^.]+$/, '') : prev));
      }

      try {
        const { stream } = await audioRef.current.startFromAudioFile(source, startSec);
        rollingSttRef.current = '';
        await wireAndStartAdapters(stream, startSec);
      } catch {
        setErrorMessage('오디오 파일 스트리밍을 시작하지 못했습니다.');
      }
    },
    [wireAndStartAdapters],
  );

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
      const terms = res.glossary.map((g) => g.right);
      sttRef.current?.updateContextTerms(terms);
      shadowSttRef.current?.updateContextTerms(terms);
      return res.retroactiveCount;
    },
    [utterances, pushUndo],
  );

  /**
   * Resolves the active Focus Question with a single digit key (`1` or `2`):
   * - If picking a different word than `targetSpan`, registers it in live glossary
   *   (retroactive + prospective!) and upgrades block provenance to `◐` verified.
   */
  const resolveFocusQuestion = useCallback(
    (optionIndex: number) => {
      if (!focusQuestion) return false;
      const opt = focusQuestion.options[optionIndex];
      if (!opt) return false;

      if (focusQuestion.targetSpan && opt.value !== focusQuestion.targetSpan) {
        applyGlossaryFix(focusQuestion.targetSpan, opt.value);
      }

      setBlocks((prev) =>
        prev.map((b) =>
          b.id === focusQuestion.blockId
            ? { ...b, provenance: 'verified', showAmberDot: false, revisedOnce: true }
            : b,
        ),
      );
      flashHighlight(focusQuestion.blockId);
      dismissFocusQuestion();
      return true;
    },
    [focusQuestion, applyGlossaryFix, flashHighlight, dismissFocusQuestion],
  );

  /**
   * Digit `1..9` handler per DESIGN_SYSTEM.md §6.5:
   * - If a Focus Question is open and option exists -> resolves the Focus Question in 1 key!
   * - Otherwise -> switches active live tail speaker ONLY (never corrupts settled blocks).
   */
  const handleDigitKey = useCallback(
    (keyNum: number) => {
      if (focusQuestion && keyNum >= 1 && keyNum <= focusQuestion.options.length) {
        resolveFocusQuestion(keyNum - 1);
        return;
      }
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
    [focusQuestion, resolveFocusQuestion],
  );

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

  const splitBlockAtTerm = useCallback(
    (blockId: string, term: string) => {
      const blk = blocksRef.current.find((b) => b.id === blockId);
      if (!blk) return;
      const idx = blk.text.indexOf(term);
      if (idx <= 1) return;
      const leftText = blk.text.slice(0, idx).trim();
      const rightText = blk.text.slice(idx).trim();
      if (!leftText || !rightText) return;

      const curIdx = speakersRef.current.findIndex((s) => s.id === blk.speakerId);
      const nextSp = speakersRef.current[(curIdx + 1) % Math.max(1, speakersRef.current.length)] ?? speakersRef.current[0];
      pushUndo(`화자 턴 분리 → ${nextSp.name}`);

      const secondId = `blk-split-${Date.now()}`;
      const midTs = Math.floor((blk.timestampSec + blk.endSec) / 2);
      const first: MinutesBlock = {
        ...blk,
        endSec: midTs,
        rawText: leftText,
        text: leftText,
        flaggedSpans: detectFlaggedSpans(leftText, blk.confidence, glossaryRef.current),
      };
      const second: MinutesBlock = {
        ...blk,
        id: secondId,
        timestampSec: midTs,
        speakerId: nextSp.id,
        rawText: rightText,
        text: rightText,
        provenance: 'verified',
        flaggedSpans: detectFlaggedSpans(rightText, blk.confidence, glossaryRef.current),
      };

      setBlocks((prev) => {
        const out: MinutesBlock[] = [];
        for (const item of prev) {
          if (item.id === blockId) out.push(first, second);
          else out.push(item);
        }
        return out;
      });
      flashHighlight(secondId);
    },
    [pushUndo, flashHighlight],
  );

  /** Renames clusters and past minutes together. Refs update synchronously for the next queued instruction. */
  const applySpeakerNames = useCallback((nameById: ReadonlyMap<string, string>) => {
    const before = speakersRef.current;
    const rename = (list: SpeakerCluster[]) =>
      list.map((s) => {
        const name = nameById.get(s.id);
        return name ? { ...s, name, isNamed: true } : s;
      });
    speakersRef.current = rename(before);
    setSpeakers(rename);
    structuredItemsRef.current = renameItemSpeakers(structuredItemsRef.current, before, nameById);
    setStructuredItems((prev) => renameItemSpeakers(prev, before, nameById));
  }, []);

  const renameSpeakerCluster = useCallback(
    (speakerId: string, newName: string) => {
      const trimmed = newName.trim();
      if (!trimmed) return;
      pushUndo(`화자 이름 → ${trimmed}`);
      invalidateProofreader();
      applySpeakerNames(new Map([[speakerId, trimmed]]));
    },
    [pushUndo, invalidateProofreader, applySpeakerNames],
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
          setBlocks((prev) => prev.map((b) => (b.id === match.id ? { ...b, pruned: true } : b)));
          setLedger((prev) => prev.filter((l) => l.blockId !== match.id));
        }
      } else if (cmd.kind === 'flip-polarity') {
        const targetLedger = [...ledgerRef.current].reverse().find((l) => l.kind === 'decision');
        if (targetLedger) {
          pushUndo(`결정 → ${cmd.targetPolarity}`);
          const nextText = targetLedger.text.replace(/(확정|보류|취소)/g, cmd.targetPolarity);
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
      } else if (parsed.kind === 'term') {
        applyGlossaryFix(parsed.heard, parsed.fixed);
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
        }
      } else if (parsed.kind === 'decision' || parsed.kind === 'todo') {
        const ts = Math.max(0, Math.floor(now - parsed.backdateSec));
        const ownerSp =
          parsed.kind === 'todo' && parsed.owner
            ? speakersRef.current.find((s) => s.name === parsed.owner)
            : undefined;
        const spId = ownerSp?.id ?? activeSpeakerRef.current;
        const blkId = `blk-${parsed.kind}-${Date.now()}`;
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
            kind: parsed.kind === 'decision' ? 'decision' : 'action',
            text: parsed.text,
            timestampSec: ts,
            blockId: blkId,
            speakerId: spId,
            provenance: 'human',
            confirmed: true,
          },
        ]);
        flashHighlight(blkId);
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
    [composerText, seenAgendas, switchAgenda, applyGlossaryFix, renameSpeakerCluster, flashHighlight],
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
    shadowSttRef.current?.stop();
    shadowSttRef.current = null;
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (audioRef.current?.hasAudio()) await audioRef.current.stop();
    setIsRecording(false);
    // The relay flushes metered seconds on close; give it a beat, then show the new balance
    window.setTimeout(() => void refreshQuota(), 800);
    setInterimText('');
    setDrawerOpen(false);
    setSettingsOpen(false);
    setComposerOpen(false);
    setPendingDestructive(null);
    dismissFocusQuestion();

    const settled = blocksRef.current.map((b) =>
      b.status === 'forming' ? { ...b, status: 'settled' as const } : b,
    );
    setBlocks(settled);

    const queue = buildRankedWrapUpQueue(settled, speakersRef.current, 7);
    const hasFlaggedWrapUp = queue.some((c) => c.reason === 'flag');
    setVerifyCards(queue);
    if (hasFlaggedWrapUp || (queue.length > 0 && structuredItemsRef.current.length === 0)) {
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
        proxy: proxyRef.current,
      });
      setMinutesDoc({ ...doc, structuredItems: structuredItemsRef.current, mermaid: mermaidRef.current });
      setIsSynthesizing(false);
      setPhase('minutes');
    }
  }, [title, settings, dismissFocusQuestion, refreshQuota]);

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
      proxy: proxyRef.current,
    });
    setMinutesDoc({ ...doc, structuredItems: structuredItemsRef.current, mermaid: mermaidRef.current });
    setIsSynthesizing(false);
    setStatusMessage(enhancedByLlm ? 'LLM 보조 정리 완료 (확정 사실 불변)' : '회의록 완성');
    setPhase('minutes');
  }, [title, verifyCards, settings]);

  const adoptSteeringRules = useCallback((rules: Array<{ wrong: string; right: string }>) => {
    if (rules.length === 0) return;
    let curG = glossaryRef.current;
    let curU = utterancesRef.current;
    for (const r of rules) {
      const applied = addOrUpdateGlossaryRule(curG, curU, r.wrong, r.right);
      curG = applied.glossary;
      curU = applied.utterances;
    }
    glossaryRef.current = curG;
    utterancesRef.current = curU;
    setGlossary(curG);
    saveGlossary(curG);
    setUtterances(curU);
    setBlocks((prev) => applyGlossaryToBlocks(prev, curG));
    sttRef.current?.updateContextTerms(curG.map((g) => g.right));
  }, []);

  const drainSteeringQueue = useCallback(async () => {
    if (steeringRunningRef.current) return;
    steeringRunningRef.current = true;
    setIsSteeringBusy(true);
    try {
      while (steeringQueueRef.current.length > 0) {
        const job = steeringQueueRef.current.shift()!;
        setSteeringPendingCount(steeringQueueRef.current.length);

        invalidateProofreader();
        pushUndo('Steering 반영');

        const mermaidAtStart = mermaidRef.current;
        const patch = await applySteeringChatInstruction({
          instruction: job.text,
          targetItemId: job.targetItemId,
          currentItems: structuredItemsRef.current,
          recentUtterances: utterancesRef.current,
          currentAgenda: agendaRef.current,
          elapsedSec: elapsedRef.current,
          speakers: speakersRef.current,
          glossary: glossaryRef.current,
          currentMermaid: mermaidAtStart,
          settings,
          proxy: proxyRef.current,
        });

        // A Proofreader run started while the Steering call was in flight predates this patch
        invalidateProofreader();
        // The phrase may have been still in the live bar when the user typed it: retry on fresh bullets
        if (patch.affectedItemIds.length === 0 && patch.reply.startsWith('⚠') && !job.targetItemId && isBareCorrection(job.text)) {
          const retry = tryLocalTypoPatch(job.text, structuredItemsRef.current, mermaidRef.current, Date.now(), 0.5);
          if (retry) {
            Object.assign(patch, retry);
          } else {
            // The phrase is likely still being spoken: hold it and apply when it lands as a bullet
            pendingCorrectionsRef.current.push(createPendingCorrection(job.text, Date.now()));
            patch.reply = `⏳ "${job.text}" — 아직 회의록에 없어 대기 중. 해당 발화가 올라오면 바로 고칩니다 (30초).`;
          }
        }
        structuredItemsRef.current = mergeSteeringPatch(structuredItemsRef.current, patch);
        setStructuredItems((latest) => mergeSteeringPatch(latest, patch));
        if (patch.speakerRenames) {
          const nameById = new Map<string, string>();
          for (const r of patch.speakerRenames) {
            const sp = resolveSpeakerByLabel(r.from, speakersRef.current);
            if (sp) nameById.set(sp.id, r.to);
          }
          applySpeakerNames(nameById);
        }
        if (patch.mermaid && patch.mermaid !== mermaidAtStart) {
          mermaidRef.current = patch.mermaid;
          setMermaid(patch.mermaid);
        }
        adoptSteeringRules(patch.newGlossaryRules);
        flashItemIds(patch.affectedItemIds);
        setSteeringMessages((prev) => [
          ...prev,
          {
            id: `sm-a-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
            role: 'agent',
            text: patch.reply,
            timestampSec: Math.floor(elapsedRef.current),
            affectedItemIds: patch.affectedItemIds,
          },
        ]);
      }
    } finally {
      steeringRunningRef.current = false;
      setSteeringPendingCount(0);
      setIsSteeringBusy(false);
    }
  }, [settings, pushUndo, flashItemIds, invalidateProofreader, applySpeakerNames, adoptSteeringRules]);

  // Apply corrections that were waiting for their phrase to reach the minutes
  useEffect(() => {
    if (pendingCorrectionsRef.current.length === 0) return;
    const { patches, remaining } = applyPendingCorrections(
      pendingCorrectionsRef.current,
      structuredItems,
      mermaidRef.current,
      Date.now(),
    );
    pendingCorrectionsRef.current = remaining;
    if (patches.length === 0) return;
    invalidateProofreader();
    for (const patch of patches) {
      structuredItemsRef.current = mergeSteeringPatch(structuredItemsRef.current, patch);
      setStructuredItems((latest) => mergeSteeringPatch(latest, patch));
      adoptSteeringRules(patch.newGlossaryRules);
    }
    flashItemIds(patches.flatMap((p) => p.affectedItemIds));
    setSteeringMessages((prev) => [
      ...prev,
      ...patches.map((patch, i) => ({
        id: `sm-p-${Date.now()}-${i}`,
        role: 'agent' as const,
        text: patch.reply,
        timestampSec: Math.floor(elapsedRef.current),
        affectedItemIds: patch.affectedItemIds,
      })),
    ]);
  }, [structuredItems, invalidateProofreader, adoptSteeringRules, flashItemIds]);

  const sendSteeringInstruction = useCallback(
    async (instruction: string, targetItemId?: string | null) => {
      const clean = instruction.trim();
      if (!clean) return;
      invalidateProofreader();

      const ts = Math.floor(elapsedRef.current);
      setSteeringMessages((prev) => [
        ...prev,
        { id: `sm-u-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, role: 'user', text: clean, timestampSec: ts },
      ]);
      // Omitted target falls back to the current pin; explicit null steers the whole minutes
      steeringQueueRef.current.push({
        text: clean,
        targetItemId: targetItemId === undefined ? pinnedItemIdRef.current : targetItemId,
      });
      pinnedItemIdRef.current = null;
      setPinnedItemId(null);
      setSteeringPendingCount(steeringQueueRef.current.length);
      await drainSteeringQueue();
    },
    [drainSteeringQueue, invalidateProofreader],
  );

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

  const resetMeeting = useCallback(() => {
    sttRef.current?.stop();
    shadowSttRef.current?.stop();
    audioRef.current?.dispose();
    proofreadAbortRef.current?.abort();
    proofreadAbortRef.current = null;
    steeringQueueRef.current = [];
    pendingCorrectionsRef.current = [];
    setSteeringPendingCount(0);
    setPinnedItemId(null);
    steeringEpochRef.current += 1;
    if (timerRef.current !== null) window.clearInterval(timerRef.current);
    if (synthTimerRef.current !== null) window.clearTimeout(synthTimerRef.current);
    if (flashItemsTimerRef.current !== null) window.clearTimeout(flashItemsTimerRef.current);
    setIsRecording(false);
    setIsSyncingAgent(false);
    setIsSteeringBusy(false);
    rollingSttRef.current = '';
    setElapsedSec(0);
    setUtterances([]);
    setInterimText('');
    setBlocks([]);
    setLedger([]);
    setStructuredItems([]);
    setMermaid(undefined);
    setSteeringMessages([]);
    setFlashedIds([]);
    pendingSynthRef.current = [];
    setAbStats({});
    setVerifyCards([]);
    setMinutesDoc(null);
    setErrorMessage(null);
    setComposerText('');
    setComposerOpen(false);
    setPendingDestructive(null);
    dismissFocusQuestion();
    setPhase('live');
  }, [dismissFocusQuestion]);

  return {
    phase,
    setPhase,
    title,
    setTitle,
    settings,
    updateSettings,
    proxyCaps,
    routeDecision,
    abStats,
    isRecording,
    elapsedSec,
    statusMessage,
    errorMessage,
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
    focusQuestion,
    resolveFocusQuestion,
    dismissFocusQuestion,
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
    startMeetingFromAudioFile,
    stopMeetingToVerify,
    finalizeMinutes,
    flagMoment,
    handleDigitKey,
    reassignBlockSpeaker,
    splitBlockAtTerm,
    renameSpeakerCluster,
    submitComposer,
    applyDestructiveCommand,
    applyGlossaryFix,
    structuredItems,
    mermaid,
    steeringMessages,
    isSyncingAgent,
    isSteeringBusy,
    steeringPendingCount,
    flashedIds,
    steerOpen,
    setSteerOpen,
    sendSteeringInstruction,
    pinnedItemId,
    setPinnedItemId,
    autoDiagram,
    setAutoDiagram,
    editBlockInline,
    acceptPendingRevision,
    playSnippetAt,
    confirmVerifyCard,
    resetMeeting,
    quota,
    billing,
    accountError,
    refreshQuota,
  };
}
