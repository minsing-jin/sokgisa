import { useEffect, useState } from 'react';
import type { SpeakerCluster, VerifyCard } from '../types/meeting';
import { formatTime } from '../types/meeting';

interface VerifyViewProps {
  active: boolean;
  cards: VerifyCard[];
  speakers: SpeakerCluster[];
  onPlayAt: (sec: number) => void;
  onConfirmCard: (id: string, editedText?: string) => void;
  onRenameSpeaker: (speakerId: string, name: string) => void;
  onFinish: () => void;
  onBack: () => void;
  isSynthesizing: boolean;
}

export function VerifyView({
  active,
  cards,
  speakers,
  onPlayAt,
  onConfirmCard,
  onRenameSpeaker,
  onFinish,
  onBack,
  isSynthesizing,
}: VerifyViewProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [speakerDrafts, setSpeakerDrafts] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!active) return;
    const firstPending = cards.findIndex((c) => c.status === 'pending');
    setActiveIndex(firstPending === -1 ? cards.length : firstPending);

    const initDrafts: Record<string, string> = {};
    cards.forEach((c) => {
      initDrafts[c.id] = c.finalText;
    });
    setDrafts(initDrafts);

    const initSp: Record<string, string> = {};
    speakers.forEach((s) => {
      initSp[s.id] = s.name;
    });
    setSpeakerDrafts(initSp);
  }, [active, cards.length]);

  const doneCount = cards.filter((c) => c.status === 'confirmed' || c.status === 'edited').length;
  const allDone = cards.length > 0 && doneCount >= cards.length;
  const activeCard = cards[activeIndex];

  const handleConfirm = (card: VerifyCard) => {
    if (card.reason === 'speaker') {
      Object.entries(speakerDrafts).forEach(([id, val]) => onRenameSpeaker(id, val));
      const summary = speakers.map((s) => speakerDrafts[s.id] || s.name).slice(0, 3).join(' · ');
      onConfirmCard(card.id, summary);
    } else {
      onConfirmCard(card.id, drafts[card.id] ?? card.finalText);
    }

    const nextPending = cards.findIndex(
      (c, idx) => idx > activeIndex && c.status === 'pending',
    );
    if (nextPending !== -1) {
      setActiveIndex(nextPending);
    } else {
      const anyPending = cards.findIndex((c, idx) => idx !== activeIndex && c.status === 'pending');
      setActiveIndex(anyPending === -1 ? cards.length : anyPending);
    }
  };

  // Keyboard shortcuts for Verify screen (Tab confirm, F1 3s replay)
  useEffect(() => {
    if (!active || !activeCard) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'F1') {
        e.preventDefault();
        onPlayAt(activeCard.timestampSec);
        return;
      }
      if (e.key === 'Tab') {
        // On speaker inputs, let Tab move across inputs until the last one
        const target = e.target as HTMLElement | null;
        if (activeCard.reason === 'speaker' && target?.classList.contains('spk-in')) {
          const inputs = Array.from(document.querySelectorAll('.spk-in'));
          if (inputs.indexOf(target) < inputs.length - 1) return;
        }
        e.preventDefault();
        handleConfirm(activeCard);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, activeCard, drafts, speakerDrafts]);

  return (
    <section className={`view${active ? ' on' : ''}`} aria-label="확인" aria-hidden={!active}>
      <header className="bar">
        <button type="button" className="txt" onClick={onBack} aria-label="회의로">
          ←
        </button>
        <span />
      </header>

      <div className={`gate${active ? ' run' : ''}`}>
        <i />
      </div>

      <div className="vwrap">
        <div className="vhead">
          <h1>확인</h1>
          <span className="mono">
            {doneCount} / {cards.length}
          </span>
        </div>

        <div>
          {cards.map((card, idx) => {
            const isDone = card.status === 'confirmed' || card.status === 'edited';
            const isCurrent = idx === activeIndex;

            if (isDone && !isCurrent) {
              return (
                <button
                  type="button"
                  key={card.id}
                  className="vcard done"
                  onClick={() => setActiveIndex(idx)}
                >
                  <span className="chk">✓</span>
                  <span className="mono">{formatTime(card.timestampSec)}</span>
                  <span>{card.label.split(' · ')[0]}</span>
                  <span className="ans">{card.finalText}</span>
                </button>
              );
            }

            if (!isCurrent) {
              return (
                <button
                  type="button"
                  key={card.id}
                  className="vcard pending"
                  onClick={() => setActiveIndex(idx)}
                >
                  <div className="vk">
                    <i className={`vd${card.reason === 'flag' || card.reason === 'gap' ? ' amber' : ''}`} />
                    <span className="mono">{formatTime(card.timestampSec)}</span>
                    <span>{card.label.split(' · ')[0]}</span>
                  </div>
                  <p className="vq">{card.quote}</p>
                </button>
              );
            }

            return (
              <div key={card.id} className="vcard active">
                <div className="vk">
                  <i className={`vd${card.reason === 'flag' || card.reason === 'gap' ? ' amber' : ''}`} />
                  <span className="mono">{formatTime(card.timestampSec)}</span>
                  <span>{card.label.split(' · ')[0]}</span>
                </div>
                <p className="vq">{card.quote}</p>

                {card.reason === 'speaker' ? (
                  <div className="vb names">
                    {speakers.slice(0, 3).map((sp) => (
                      <label className="spk-row" key={sp.id}>
                        <span>{sp.key}</span>
                        <input
                          className="spk-in"
                          value={speakerDrafts[sp.id] ?? sp.name}
                          onChange={(e) =>
                            setSpeakerDrafts((prev) => ({
                              ...prev,
                              [sp.id]: e.target.value,
                            }))
                          }
                        />
                      </label>
                    ))}
                  </div>
                ) : (
                  <div className="vb">
                    {card.reason === 'decision' && (
                      <>
                        {(['보류', '확정'] as const).map((choice) => {
                          const currentVal = drafts[card.id] ?? card.finalText;
                          const selected = currentVal.includes(choice);
                          return (
                            <button
                              type="button"
                              key={choice}
                              className="chip"
                              aria-pressed={selected}
                              onClick={() => {
                                const other = choice === '보류' ? '확정' : '보류';
                                const replaced = currentVal.includes(other)
                                  ? currentVal.replace(other, choice)
                                  : `${currentVal} (${choice})`;
                                setDrafts((prev) => ({ ...prev, [card.id]: replaced }));
                              }}
                            >
                              {choice}
                            </button>
                          );
                        })}
                      </>
                    )}
                    <input
                      className="v-edit"
                      value={drafts[card.id] ?? card.finalText}
                      onChange={(e) =>
                        setDrafts((prev) => ({ ...prev, [card.id]: e.target.value }))
                      }
                      aria-label="확인 문장"
                    />
                  </div>
                )}

                <div className="va">
                  <button
                    type="button"
                    className="play"
                    onClick={() => onPlayAt(card.timestampSec)}
                  >
                    ▶ 3초
                  </button>
                  <button
                    type="button"
                    className="ok"
                    onClick={() => handleConfirm(card)}
                  >
                    확인<kbd>Tab</kbd>
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <div className="vfoot">
          {allDone ? (
            <button
              type="button"
              className="primary"
              disabled={isSynthesizing}
              onClick={onFinish}
            >
              {isSynthesizing ? '정리 중…' : '회의록 완성'}
            </button>
          ) : (
            <button
              type="button"
              className="link"
              disabled={isSynthesizing}
              onClick={onFinish}
            >
              건너뛰고 바로 요약
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
