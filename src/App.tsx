import { useEffect, useState } from 'react';
import { EnginePopover } from './components/EnginePopover';
import { LivingSpine } from './components/LivingSpine';
import { MinutesView } from './components/MinutesView';
import { ReadyView } from './components/ReadyView';
import { TranscriptDrawer } from './components/TranscriptDrawer';
import { VerifyView } from './components/VerifyView';
import { useMeetingSession } from './hooks/useMeetingSession';
import { formatTime } from './types/meeting';

export function App() {
  const s = useMeetingSession();
  const [glossaryPopOpen, setGlossaryPopOpen] = useState(false);
  const [spinePopOpen, setSpinePopOpen] = useState(false);
  const [readyStage, setReadyStage] = useState(false);
  // Listening-mode global keymap per DESIGN_SYSTEM.md v2.0 §6.11
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;

      const target = e.target as HTMLElement | null;
      const inInput =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.isContentEditable;

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !inInput) {
        if (s.undoToast) {
          e.preventDefault();
          s.undoLastEdit();
        }
        return;
      }

      if (e.key === 'Escape') {
        if (s.settingsOpen) {
          s.setSettingsOpen(false);
          return;
        }
        if (glossaryPopOpen || spinePopOpen) return;
        if (s.phase === 'live' && s.focusQuestion) {
          s.dismissFocusQuestion();
          return;
        }
        if (s.phase === 'live' && s.composerOpen) {
          s.setComposerOpen(false);
          s.setPendingDestructive(null);
          return;
        }
        if (s.phase === 'live' && s.drawerOpen) {
          s.setDrawerOpen(false);
          return;
        }
        if (s.phase === 'minutes') {
          s.setPhase(s.verifyCards.length > 0 ? 'verify' : 'live');
          return;
        }
        if (s.phase === 'verify') {
          s.setPhase('live');
          return;
        }
      }

      if (readyStage || s.phase !== 'live' || inInput || s.settingsOpen || glossaryPopOpen || spinePopOpen) {
        return;
      }

      if (e.key === ' ') {
        e.preventDefault();
        if (s.isRecording) s.flagMoment();
        return;
      }

      if (e.key === 'Enter') {
        e.preventDefault();
        s.setComposerOpen(true);
        return;
      }

      if (!e.metaKey && !e.ctrlKey && !e.altKey && e.key >= '1' && e.key <= '9') {
        e.preventDefault();
        s.handleDigitKey(Number(e.key));
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [s, glossaryPopOpen, spinePopOpen, readyStage]);

  return (
    <div id="app" data-view={readyStage ? 'ready' : s.phase}>
      {/* 0 · Optional 20s Pre-flight (accessible via '준비') */}
      <ReadyView
        active={readyStage}
        onOpenSettings={() => s.setSettingsOpen(!s.settingsOpen)}
        onStart={(seed) => {
          if (seed) s.applyPreFlight(seed);
          setReadyStage(false);
          void s.startMeeting();
        }}
      />

      {/* ① Live · Typewriter Spine + Hanging Margin Ledger */}
      <section
        className={`view${!readyStage && s.phase === 'live' ? ' on' : ''}`}
        aria-label="회의 중"
        aria-hidden={readyStage || s.phase !== 'live'}
      >
        <header className="bar">
          <button
            type="button"
            className={`rec${s.isRecording ? '' : ' off'}`}
            onClick={() => s.setSettingsOpen(!s.settingsOpen)}
            aria-expanded={s.settingsOpen}
            title="SOTA 음성인식 설정"
          >
            <i className="dot" />
            <span className="mono">
              {s.isRecording ? formatTime(s.elapsedSec) : '시작'}
            </span>
          </button>

          {/* Zone A: Text-only Roster Rail */}
          <nav className={`rail${s.isRecording && !s.focusQuestion ? ' digits-bright' : ''}`} aria-label="참석자">
            {s.speakers.slice(0, 8).map((sp) => (
              <button
                type="button"
                key={sp.id}
                className={`rail-sp${sp.id === s.activeSpeakerId ? ' active' : ''}${sp.isNamed ? '' : ' unnamed'}`}
                onClick={() => s.handleDigitKey(sp.key)}
                title={`숫자 ${sp.key} 키로 화자 지정`}
              >
                <span className="ord">{sp.key}</span>
                <span>{sp.name}</span>
              </button>
            ))}
          </nav>

          <div className="bar-right">
            {!s.isRecording && s.blocks.length === 0 && (
              <button
                type="button"
                className="txt"
                onClick={() => setReadyStage(true)}
              >
                준비
              </button>
            )}
            <button
              type="button"
              className="txt"
              aria-expanded={s.drawerOpen}
              onClick={() => s.setDrawerOpen(!s.drawerOpen)}
            >
              자막
            </button>
            {s.isRecording || s.blocks.length > 0 ? (
              <button
                type="button"
                className="end"
                onClick={() => void s.stopMeetingToVerify()}
              >
                끝내기
              </button>
            ) : (
              <button
                type="button"
                className="end"
                onClick={() => void s.startMeeting()}
              >
                녹음
              </button>
            )}
          </div>
        </header>

        <LivingSpine
          blocks={s.blocks}
          ledger={s.ledger}
          speakers={s.speakers}
          activeSpeakerId={s.activeSpeakerId}
          interimText={s.interimText}
          elapsedSec={s.elapsedSec}
          isRecording={s.isRecording}
          composerOpen={s.composerOpen}
          composerText={s.composerText}
          pendingDestructive={s.pendingDestructive}
          highlightedBlockId={s.highlightedBlockId}
          focusQuestion={s.focusQuestion}
          errorMessage={s.errorMessage}
          onComposerChange={s.setComposerText}
          onComposerSubmit={() => s.submitComposer()}
          onComposerClose={() => {
            s.setComposerOpen(false);
            s.setPendingDestructive(null);
          }}
          onConfirmDestructive={() => {
            if (s.pendingDestructive) s.applyDestructiveCommand(s.pendingDestructive);
          }}
          onCancelDestructive={() => s.setPendingDestructive(null)}
          onPlayAt={(sec) => void s.playSnippetAt(sec)}
          onAcceptRevision={s.acceptPendingRevision}
          onEditBlock={s.editBlockInline}
          onApplyGlossary={s.applyGlossaryFix}
          onReassignSpeaker={s.reassignBlockSpeaker}
          onSplitTurnAtTerm={s.splitBlockAtTerm}
          onResolveQuestion={s.resolveFocusQuestion}
          onInlinePopoverChange={setSpinePopOpen}
        />
      </section>

      {/* ② Ranked 60s Wrap-Up Queue */}
      <VerifyView
        active={!readyStage && s.phase === 'verify'}
        cards={s.verifyCards}
        speakers={s.speakers}
        onPlayAt={(sec) => void s.playSnippetAt(sec)}
        onConfirmCard={s.confirmVerifyCard}
        onRenameSpeaker={s.renameSpeakerCluster}
        onFinish={() => void s.finalizeMinutes()}
        onBack={() => s.setPhase('live')}
        isSynthesizing={s.isSynthesizing}
      />

      {/* ③ Editorial Minutes (Chronological / Agenda 2nd-Projection) */}
      <MinutesView
        active={!readyStage && s.phase === 'minutes'}
        doc={s.minutesDoc}
        title={s.title}
        onTitleChange={s.setTitle}
        onPlayAt={(sec) => void s.playSnippetAt(sec)}
        onBack={() => s.setPhase(s.verifyCards.length > 0 ? 'verify' : 'live')}
      />

      {/* Hover-Freeze Transcript Drawer */}
      <TranscriptDrawer
        open={!readyStage && s.phase === 'live' && s.drawerOpen}
        utterances={s.utterances}
        interimText={s.interimText}
        glossary={s.glossary}
        speakers={s.speakers}
        onPlayAt={(sec) => void s.playSnippetAt(sec)}
        onApplyGlossary={s.applyGlossaryFix}
        onPopoverOpenChange={setGlossaryPopOpen}
      />

      {/* SOTA STT Engine Popover */}
      <EnginePopover
        open={(readyStage || s.phase === 'live') && s.settingsOpen}
        settings={s.settings}
        proxyCaps={s.proxyCaps}
        routeDecision={s.routeDecision}
        abStats={s.abStats}
        isRecording={s.isRecording}
        onChange={s.updateSettings}
        onStart={() => {
          setReadyStage(false);
          void s.startMeeting();
        }}
        onStartFile={(file) => {
          setReadyStage(false);
          void s.startMeetingFromAudioFile(file);
        }}
        onReset={s.resetMeeting}
        onClose={() => s.setSettingsOpen(false)}
      />

      {/* Floating 3s Audio Pill */}
      <div className={`player${s.playingAtSec !== null ? ' on' : ''}`} aria-live="polite">
        <span>
          {s.playingAtSec !== null ? `▶ ${formatTime(s.playingAtSec)} · 3초` : ''}
        </span>
        <u>
          <i key={s.playingAtSec ?? 'idle'} />
        </u>
      </div>

      {/* Transient Undo Pill (⌘Z) */}
      {s.undoToast && s.phase === 'live' && (
        <div className="undo-pill" role="status">
          <span>{s.undoToast.label}</span>
          <button type="button" onClick={s.undoLastEdit}>
            되돌리기 <kbd>⌘Z</kbd>
          </button>
        </div>
      )}
    </div>
  );
}
