# 속기사 코파일럿 — Design System v2.0

**Living Minutes + Zero-HITL LLM Steering Companion.**
The AI listens, structures and writes the minutes live. The human is the *Director*: on a clear meeting they press nothing; when physics fails (wrong speaker, missed distant voice, meaning-inverting error like `마주쳤어요 → 맞으셨어요`, or a decision needs steering) they intervene in 1–2 seconds with one or two keys.

Visual family: an editorial Japanese/Korean book on warm paper. Tokens carry over from v1; the screen model is new.

**Rule zero: whitespace before borders, silence before words.** If a thing can appear only when relevant, it does.
**Rule one (Zero-HITL):** every feature must have a no-input default that is correct for a clear meeting. Human input only *upgrades* provenance (○ → ◐ → ●); it is never required for the minutes to exist.
**Rule two (Director):** every AI uncertainty is answerable with ≤ 2 keystrokes, and the human can always override anything with a locked fact (`●`).

---

## 0. What changed from v1

| v1 | v2 |
|---|---|
| Blank note page + typed notes + ghost `Tab` | **Typewriter Spine**: the AI-structured minutes *are* the page; human types only to steer (Composer, on `Enter`) |
| `속기` switch, `Alt+1…9`, `!` bookmark | Removed. `Space` = ⚑ flag (backdated 8s), `1–9` = roster/alternates, `!` = lock a fact |
| Fixed 3-card 확인 gate | **Ranked wrap-up queue** (≤ 9 items, 60s, one key per item) |
| Top bar (clock · 속기 · 자막 · 끝내기) | Top bar = clock · **Roster Rail** · 자막 · 끝내기 |
| Right-side whitespace | **Margin Ledger**: hanging marginalia (labels, ⚑, `▯`, `↻`, one amber dot) |
| Single screen set | + `ready` (optional pre-flight) + **2nd-projection Agenda view** |
| Provenance `● ✓ ∅` | `○ ◐ ●` |

Kept verbatim from v1: all color/type/space/motion tokens, hairline policy, reduced-motion rule, IME safety, audio pill, transcript drawer (§9), misheard-term 1-click fix, render-time glossary.

---

## 1. Principles

1. **One spine, one column of attention.** Everything the eye follows is in the center column. Marginalia is for glance, never for reading.
2. **Reveal on relevance.** Ordinals, `○`, ledger items, composer, queue: absent until useful.
3. **Stillness Law.** A pixel the user can see never changes position or content without the user's act. The only exceptions: the tail (append-only, whole-line scroll) and ink-color settling (no movement).
4. **Silence = consent, Space = veto.** The AI proceeds; the human stops it with one key. Nothing waits for approval.
5. **One accent, used sparingly.** Sage `--accent`: focus underline, primary button, provenance `◐ ●`, revision tick. Amber `--flag` is *reserved for attention* and is budgeted (§6.9).
6. **Quiet motion.** Opacity and ≤ 8px translate only. 120 / 240 / 360ms. `prefers-reduced-motion` → ~0.

---

## 2. Tokens

```css
:root{
  /* color (unchanged) */
  --paper:#FAF9F6;  --surface:#F5F4F0;  --raised:#FFFFFF;
  --ink:#1C1917;    --muted:#78716C;    --ghost:#A8A29E;
  --hair:#E7E5E4;   /* the ONLY border color; 1px */
  --accent:#2F5D50; --accent-soft:rgba(47,93,80,.10); --accent-line:rgba(47,93,80,.35);
  --rec:#DC2626;    /* 6px recording dot only */
  --flag:#B45309;   --flag-bg:#FEF3C7;   /* amber: human ⚑ + AI ask-dot + misheard */

  /* type */
  --font-ui:"Pretendard Variable","Pretendard",-apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo","Noto Sans KR",sans-serif;
  --font-mono:ui-monospace,"SF Mono","JetBrains Mono",Menlo,Consolas,monospace;
  --fs-title:28px; --fs-topic:20px; --fs-note:18px; --lh-note:1.75;
  --fs-body:15px;  --fs-ui:13px;    --fs-meta:12px;  --fs-ord:10px;

  /* space (4px base) */
  --s-1:4px; --s-2:8px; --s-3:12px; --s-4:16px; --s-5:24px;
  --s-6:32px; --s-7:48px; --s-8:64px; --s-9:96px;

  /* layout */
  --w-sheet:640px;       /* spine: gutter + mark + text */
  --w-ledger:152px;      /* margin ledger */
  --gap-ledger:40px;     /* revision-tick channel between spine and ledger */
  --gutter:56px;         /* timestamp column */
  --mark:18px;           /* provenance column */
  --h-bar:48px;
  --tail-y:44vh;         /* optical resting line of the tail */
  --w-verify:560px;      /* wrap-up / ready column */
  --w-drawer:360px;

  /* shape & depth */
  --r-sm:6px; --r-md:12px; --r-pill:999px;
  --shadow-float:0 8px 24px rgba(28,25,23,.08),0 1px 2px rgba(28,25,23,.06);

  /* motion */
  --ease:cubic-bezier(.2,.7,.2,1);
  --dur-fast:120ms; --dur:240ms; --dur-slow:360ms;
}
```

Global: `body{font:13px/1.5 var(--font-ui);word-break:keep-all;-webkit-font-smoothing:antialiased}`. Timestamps/ordinals: `font-family:var(--font-mono);font-variant-numeric:tabular-nums`.
Focus: `:focus-visible{outline:2px solid var(--accent-line);outline-offset:3px}`. Selection: `--accent-soft`.

### Type scale

| Role | Size / LH | Weight | Color |
|---|---|---|---|
| Minutes title | 28 / 1.3 | 650, −0.02em | ink |
| Topic head, wrap-up question | 20 / 1.5 | 600, −0.01em | ink |
| Spine body (settled) | 18 / 1.75 | 400 | ink |
| Spine tail (interim) | 18 / 1.75 | 400 | `--ghost` |
| Speaker run-in | 12 / inherit | 600, +0.02em | muted |
| Ledger label | 12 / 1.5 | 400 | ghost (hover → muted) |
| Roster name | 13 | 400 (active 600) | muted (active ink) |
| Roster ordinal | 10 mono | 400 | ghost @ 60% |
| Timestamps | 12 mono | 400 | ghost @ 60% (hover 100%) |
| Drawer transcript | 15 / 1.65 | 400 | ink |
| Projection | see §11 | | |

### Allowed borders / hairlines (exhaustive)

1. Drawer left edge: `1px --hair`.
2. Underline inputs (Composer, name inputs): `1px --hair`, `--accent` on focus.
3. **Topic rule**: a 24px × 1px `--hair` segment above each topic head (book ornament, not a divider).

Nothing else has a line. Grouping = space (`--s-6` between topics, `6px` between blocks) or a `--surface` fill.

---

## 3. Layout grid — three zones

```
┌──────────────────────────────────────────────────────────────────────────┐
│ ● 14:22      1 민수   2 지영   3 현우   · 화자 4            자막   끝내기 │  ← ZONE A  Roster Rail (48px, sticky)
├──────────────────────────────────────────────────────────────────────────┤
│                                                                          │
│   13:58    ○  결정… 문장이…                              결정            │  ← ZONE B  Typewriter Spine (center)
│   14:02    ◐  민수  …마주쳤어요                      ⚑  1 마주쳤어요     │  ← ZONE C  Margin Ledger (hangs right)
│   14:05    ●  지영  …                                    할 일 · 지영    │
│   14:20       현우  그래서 금요일 전에는 배─▌                            │  ← tail
└──────────────────────────────────────────────────────────────────────────┘
```

### 3.1 Block grid (single source of alignment)

Every row on the spine — block, topic head, tail — is one grid with the same columns, so timestamps, marks, text and ledger align on every screen:

```css
.sheet{
  --cols: var(--gutter) var(--mark) minmax(0,1fr) var(--gap-ledger) var(--w-ledger);
  width: calc(var(--w-sheet) + var(--gap-ledger) + var(--w-ledger));
  margin-left: max(24px, calc(50vw - var(--w-sheet) / 2));   /* spine centered, ledger HANGS into right margin */
  padding: calc(var(--h-bar) + 8vh) 0 calc(100vh - var(--tail-y));
}
.row{ display:grid; grid-template-columns:var(--cols); column-gap:0; margin-top:6px; }
.row > .ts     { grid-column:1; text-align:right; padding-right:var(--s-3); font:12px/var(--lh-note) var(--font-mono); color:var(--ghost); opacity:.6 }
.row > .mark   { grid-column:2; display:flex; justify-content:center; padding-top:calc((var(--fs-note)*var(--lh-note) - 8px)/2) }
.row > .text   { grid-column:3; font-size:var(--fs-note); line-height:var(--lh-note); }
.row > .rev    { grid-column:4; position:relative; contain:size; }   /* revision tick channel */
.row > .ledger { grid-column:5; position:relative; contain:size; }   /* marginalia */
```

**`contain:size` on `.rev` and `.ledger` is mandatory**: those cells contribute 0 intrinsic height, stretch to the row, and their children are `position:absolute`. Ledger content can therefore *never* change the height of a block (the structural guarantee behind the Stillness Law).

### 3.2 Responsive

| Viewport | Behavior |
|---|---|
| ≥ 1100px | Spine centered, ledger hangs right (above) |
| 880–1099px | Whole group centered: `margin-inline:auto`; spine shifts left of center |
| < 880px | Ledger collapses **inline**: `.ledger{grid-column:3;position:static;contain:none;order:2}` — a single 12px ghost line under the block, rendered only when non-empty; revision tick becomes a 2px left border-less ghost `↻` at the end of line |
| ≤ 640px | `--gutter:44px`, side padding 16px; rail shows active speaker + `+n` only; ordinals hidden (tap targets instead) |

### 3.3 Calm budget (the answer to Edge 4)

Hard constraints so three zones read as one page:

- Rail: **text only** — no pills, avatars, borders. One underlined active name at a time.
- Ledger: **labels only** — ≤ 1 item per block, ≤ 14 characters, one line, ellipsis. Content lives in the spine; the ledger only *classifies* (결정 / 할 일 · owner) like a book margin note.
- Ledger default color `--ghost`; only `⚑` (`--flag`), amber dot and `↻` carry hue.
- Max visible: **1 amber dot, ≤ 1 `▯`, ≤ 3 revision ticks** per viewport.
- No ledger rule, no ledger background. The 24px topic rule is the only structural line.
- Ledger items for ○ blocks with no label are simply absent: the right margin is empty most of the time.

---

## 4. Screen flow

```
ready ──[시작 / Enter]──▶ live ──[끝내기]──▶ wrap (≤60s) ──[회의록 완성]──▶ minutes
  ▲ optional, skippable      ◀──[Esc / ←]──┘         ◀──[Esc / ←]──┘
                              └──▶ projection (separate window, any time)
```

State: `'ready'|'live'|'wrap'|'minutes'`. Screen transition (all): outgoing `opacity→0`, incoming `opacity 0→1` + `translateY(8px→0)`, 360ms `--ease`. Hidden layers: `inert` + `visibility:hidden`. Focus lands on the screen's primary control.

---

## 5. `ready` — 20-second pre-flight that is not a form (Edge 1)

**Principle: pre-flight is a seed, never a gate.** Every seeded datum is also learnable live, so skipping costs only a little accuracy.

### 5.1 Layout

Column `--w-verify` (560px), centered, `padding-top:22vh`. Exactly:

1. 12px muted label `붙여넣기`.
2. **One** textarea (3 rows, `--surface` fill, `--r-md`, no border, 15px). Placeholder (single line, ghost): `초대장 · 참석자 · 안건`.
3. Below it, only after content exists: three summary chips on one line (`참석 5` `안건 3` `용어 4`; 32px pill, `--surface`). Click a chip → expands inline into an editable list (names one per line / numbered agenda / `a → b` glossary) with an `×` per row. Nothing else.
4. Optional chip `지난 회의와 같이` (shown only if a saved meeting from the last 14 days exists): one click loads its roster + glossary (not agenda).
5. Primary button `시작` (44px, accent). **Always enabled, always the same label**: with an empty field it *is* the skip.

### 5.2 Input paths (cost in actions)

| Path | Actions |
|---|---|
| Skip | 1 click on `시작`, or `Enter` on an empty field |
| Paste calendar invite / Slack / mail | `⌘V` anywhere on the screen (auto-focuses field) → `Enter` |
| One-liner | type `민수 지영 현우 / 로드맵 리뷰` → `Enter` (`/` separates roster from agenda; `,` `、` newline also split) |
| Drop `.ics` | drag onto the screen; same parser |

`Enter` submits when the field is empty **or** the parse is done; `Shift+Enter` = newline. No required field, no validation errors, no step 2.

### 5.3 Parsing (never blocks)

1. **Fast path (≤ 100ms, local regex):** emails → names (`local-part` and display names), lines with times/`Zoom`/`Meet` ignored, numbered/bulleted lines → agenda, `A=B` → glossary, capitalized/Latin tokens → glossary candidates.
2. **LLM refine (≤ 2s, async):** classifies tokens into roster / agenda / glossary / noise. Chip counts update **in place** (no layout shift; the numbers are tabular).
3. **Failure/timeout:** the raw text is kept and injected verbatim into the LLM system context (`seed.raw`). Start is never disabled.

### 5.4 Zero-form fallbacks during the meeting

| Missing seed | Live fallback |
|---|---|
| Roster | Diarization clusters appear as ghost `· 화자 N`; self-introductions (`저는 민수입니다`) and vocatives (`지영 님`) bind a name automatically (provenance ◐, rail name fades in). Human can bind with `@이름` in the Composer or digit on a `who` Question |
| Agenda | LLM topic segmentation creates topic heads; `/안건 text` adds or renames one |
| Glossary | 1-click fix (§9) or `/용어 heard=fixed` |

```ts
type Seed = {
  raw: string;                       // always kept
  roster: { name:string; email?:string; role?:string }[];
  agenda: { id:string; title:string }[];
  glossary: Record<string,string>;   // heard → fixed (render-time, v1 contract)
  source: 'skip'|'paste'|'ics'|'recent';
};
```

---

## 6. `live` — Typewriter Spine

### 6.1 Zone A: Roster Rail

48px sticky bar, `padding:0 24px`, no border, `--paper` @ 92% + `blur(8px)`. Three regions in one flex row:

- **Left:** 6px `--rec` dot (2.4s breathe; `--ghost` + static when not live) + mono clock.
- **Center (the rail):** left edge aligned to the spine **text column** (`margin-left:calc(50vw - var(--w-sheet)/2 + var(--gutter) + var(--mark))` on ≥ 880px). Names in a row, 24px gap: `<ordinal> <name>`. Ordinal = 10px mono `--ghost` @ 60%. Active speaker (from diarization, 200ms debounce): name `--ink`, 600, **1.5px `--accent` underline, offset 6px** (opacity-only transition). Unbound cluster: `· 화자 N` ghost, no ordinal. > 9 names: first 9 then `+n` (no ordinals).
- **Right:** `자막` text button, `끝내기` soft-accent pill. (Top-bar element count stays ≤ 4: clock, rail, 자막, 끝내기.)

**Digit brightness rule** (key to `1–9`): ordinals sit at 60% ghost by default; when the digit set is the *active target* (§6.5) they rise to `--accent` 100% for as long as the target is live; then fade back. At most one digit set is bright at any moment, and that set is where `1–9` goes.

### 6.2 Zone B: spine content

Blocks (LLM-structured, speaker-turn paragraphs of 1–3 sentences) in chronological order, plus the tail.

**Block row contents:**
- `ts` — block start time (mono). Printed on every block; 60% ghost.
- `mark` — provenance glyph (§6.7).
- `text` — `[speaker run-in] body`. Run-in = 12px/600 muted name + 8px gap, only when the speaker changed from the previous block. Unbound speaker: ghost `화자 N`.

**Topic head** (LLM or `/안건`): same grid; `text` is 20px/600 ink; 24px topic rule above (§2); `--s-6` space above the rule. No ts column content except the time.

**Decisions and todos are ordinary blocks** carrying a ledger label (`결정`, `할 일 · 지영`); their text style does not change. This keeps the spine one rhythm.

**Settled-block immutability:** once a block's text is rendered *and visible*, it changes only by (a) a human act, (b) the fold rule (§6.4), or (c) ink color settling from ghost → ink (no layout effect).

### 6.3 Tail: the typewriter

The tail is the last row of the spine; its `text` cell holds interim + final tokens.

- **Colors:** interim tokens `--ghost`; tokens that become *final* cross to `--ink` over 240ms (color only). Tokens never reorder; if the recognizer revises an interim word, the old word is replaced in place with a 120ms opacity swap (it is still ghost, so this is quiet).
- **Reveal pacing (smoothing):** incoming tokens go into a queue; the renderer emits characters at `rate = clamp(18, backlog / 0.8s, 90)` cps so bursts never jump and the tail is never > 1.2s behind the audio. Backlog > 400 chars → flush.
- **Caret:** 1.5px `--accent` bar, steady at 55% opacity (no blink).
- **Position:** the tail's baseline rests at `--tail-y` (44vh). New lines scroll the page **by whole line-heights** (`scrollBy({top: lineHeight, behavior:'smooth'})`, 240ms `--ease`), never by fractions.
- **Settling:** when the structurer closes the tail (pause ≥ 1.8s, speaker change, or ≥ 240 chars) it becomes a block *in place*: same box, only the timestamp/mark/run-in fade in (240ms) in already-reserved columns. The structurer may split the tail into two blocks; the split inserts a 6px margin between rows and is only performed when the tail is the last row (no block moves above the viewport).
- **Detach:** if the user scrolls up (wheel/touch/`PageUp`), tail-follow stops and a single floating mono `↓ 지금` appears bottom-center (the only floating element besides the audio pill). Click or `End` re-attaches.

### 6.4 Off-screen revision transparency (Edge 3)

The LLM continuously re-reads recent context and may propose a better version of a *settled* block (glossary now known, speaker bound, coreference resolved, etc.). Every proposal is classified **once, deterministically**:

```ts
type RevisionClass = 'surface' | 'semantic';
// semantic if the diff touches ANY of: numbers/dates/units, negation/modality
// (안·못·않·없·아니·금지·말자·~지 마), decision verbs (확정·보류·검토·도입·폐기·승인·반려),
// named entities/owners, or flips a ◐/● span. Else surface.
```

| | Block is **off-screen** (bottom edge ≥ 120px above viewport top, or below the viewport) | Block is **on-screen** |
|---|---|---|
| `surface` | **Apply silently** (`overflow-anchor:auto` keeps the visible area still). Ledger gets a persistent ghost `↻` | **Pending tick** (below). Applies at the fold, or on click |
| `semantic` | Never applied. Enters the Question pipeline (§6.5) as a `risk` item: amber dot if budget allows, else wrap-up queue | Same — no tick, no auto-apply. Meaning-changing text is never changed by silence |
| Block is ● or contains a locked span | Never revised; proposal discarded | Same |

**The pending tick** (on-screen surface revisions only):

```css
.rev .tick{                         /* in the 40px channel, aligned to the first changed line */
  position:absolute; left:12px; top:calc(var(--line-index) * var(--fs-note) * var(--lh-note) + 6px);
  width:2px; height:16px; border-radius:1px;
  background:var(--accent); opacity:0; transition:opacity var(--dur-slow) var(--ease);
}
.rev .tick[data-on]{ opacity:.45 }
.rev .tick::before{ content:""; position:absolute; inset:-8px -10px; }   /* 22×32 hit area */
.rev .tick:hover,.rev .tick:focus-visible{ opacity:.9 }
```

- No motion, no color other than sage at 45%. It is a *whisper*: 2×16px, on-screen only while a proposal exists. Max 3 visible; the rest coalesce into the top-most one.
- **Hover/focus** → the ledger cell of that row shows a 12px diff peek: `<del>맞으셨어요</del> → 마주쳤어요` (old `--ghost` strikethrough, new `--ink`). Nothing in the spine moves.
- **Apply paths** (all reflow-safe):
  1. **At the fold (default, zero input):** the first moment the block leaves the viewport, the revision applies silently. The user never sees a change.
  2. **Click tick:** applies *in place*. A hidden measurer computes the new wrapped height. If the **line count is unchanged** → 240ms opacity crossfade of the changed span, no layout change. If it **changes**, the block's top edge stays fixed and rows below translate over 240ms `--ease` (user-initiated, predictable; scroll anchor = the block's top).
  3. **Tail-follow active:** ticks on blocks still within the top 40% of the viewport are held until they fold; they are not offered earlier (reduces tick flicker during fast scrolling).
- **After apply**: the changed span gets `background:var(--accent-soft)` fading to transparent over 2.4s; ledger shows ghost `↻` (persistent). Hover `↻` → peek `이전: 맞으셨어요` with click to **revert** (`⌘Z` also reverts the last revision). A reverted revision is blacklisted for that block and the span becomes ◐ (human-reviewed).
- `↻` persists into the minutes view (§10).

### 6.5 Question pipeline — the one thing that can ask for attention

All uncertainty (human or AI-originated) becomes a `Question`:

```ts
type QuestionKind = 'flag'|'who'|'risk'|'gap'|'term';
type Question = {
  id:string; kind:QuestionKind;
  anchor:{ t0:number; t1:number; blockId?:string };   // audio span
  options:{ label:string; value:string }[];           // 'who': roster entries; others: alternates
  recommended?:number;                                // index into options, default pick on Enter
  origin:'human'|'ai'; score:number;                  // 0..1
  state:'open'|'resolved'|'dismissed'|'expired';
  resolvedBy?:'digit'|'enter'|'lock'|'queue'|'silent';
};
```

**Single Focus Question.** At most one Question holds the digit keys: the newest open Question that is (a) in the viewport and (b) ≤ 25s old (**Focus TTL**). While it exists:
- the ledger row shows its options as numbered lines (12px, ≤ 10 chars): `1 마주쳤어요` `2 맞으셨어요` (kind `who`: shows `누구? 1 · 3` and the roster ordinals brighten instead);
- `1–9` resolves it immediately (resolved ⇒ provenance ◐, ledger option list collapses to a ghost `✓`);
- `Esc` dismisses it ("괜찮아요": ○ stays, queue item removed, trains thresholds);
- when no Focus Question exists, `1–9` set the **current speaker of the tail** (bright rail digits).

**Alternates pipeline** for `flag` Questions: on `Space`, the clip `[T−8s, T]` is re-decoded with a second opinion (N-best from the primary STT where available, plus LLM re-score with glossary, plus local re-decode when configured). Options arrive within ~2s; until then the ledger shows `⚑` and a 1px ghost dotted line (no spinner). If no alternates: only `⚑` + `▶ 3초`; the item waits in the wrap-up queue.

### 6.6 `Space` ⚑ — the primary reflex

- **Backdated:** on `keydown(Space)` at time *T*, the flag span is `[T−8s, T]`, then snapped: start moves to the nearest sentence boundary within `[T−12s, T−6s]`; end = tail end. (Reflex lag is ~2–4s from the error to the keypress; the 8s window catches it.)
- **Visual:** the span gets `background:var(--flag-bg)` @ 60% for 1.2s then settles to `text-decoration: underline dotted var(--flag) 1px` @ 50% (offset 5px). Ledger shows a 10px SVG flag `⚑` (`--flag`). This is the *only* hue change in the spine.
- **Not budgeted** (human-initiated). Never throttled. Pressing `Space` again within 1.2s **toggles it off** (undo). Pressing it within an open gap/amber question's anchor merges into that Question (origin becomes `human`).
- **Effect on the minutes:** every ⚑ appears first in the wrap-up queue (§8); unresolved ⚑ blocks are marked `○ + ⚑` in the minutes until resolved.

### 6.7 Provenance ink `○ ◐ ●`

Mark column glyph, 8px inline SVG centered in the 18px slot. Derivation is a pure function of events; no UI to set it directly.

| Glyph | Meaning | Derived when | Style |
|---|---|---|---|
| `○` | AI only | default | 1.25px stroke `--ghost`, fill none |
| `◐` | AI text + human corroboration | any of: flag resolved by pick, wrap-up Enter/digit, `who` digit bound, revision reverted | stroke `--accent`, left half filled `--accent` |
| `●` | Human-authored / **Locked Fact** | text came from the Composer (`!`, `-`, free text, `/결정`) or a typed override | filled `--accent` |

- **Silence never upgrades**: not flagging ≠ approving. Auto-promoted decisions (§11.3) stay `○`.
- Block-level rule: ● only if the whole block is human text; otherwise any locked span makes the block ◐ and the span gets `text-decoration: underline var(--accent-line) 1px; underline-offset:5px` (shown on block hover and in minutes).
- Visibility: **`○` is hidden in listening mode** (reveal on hover/focus of the row and always in `minutes`); `◐ ●` always visible. The absence of a glyph in the live view therefore means "AI only".
- Locked spans are immutable to the structurer, revisions, glossary re-render and the final-summary LLM (ESSENCE rule).

### 6.8 Gap Detector `▯` (Edge 2)

A gap is a window where speech probably happened but the transcript may be missing or wrong (distant voice, crosstalk). **Conservative by construction: a gap is silent unless proven; visible gaps never take focus, never use amber, never make sound.**

```ts
type GapSignals = {
  durMs:number;
  vad:number;               // mean speech prob over the window
  asrTokens:number;         // final tokens inside window
  asrConf:number|null;      // mean token conf, null if no tokens
  overlap:number;           // diarizer overlap/changepoint prob
  selfEcho:boolean;         // local mic is the speaker (own voice) → never a gap
};

// Candidate: ≥ 1.5s of vad ≥ 0.6 AND (asrTokens==0 || asrConf<0.35)
// Strong (may be shown live) = candidate && durMs ≥ 3000 && (overlap ≥ 0.5 || asrTokens==0)
//   && !selfEcho && no ⚑ already covers it && live budget ok
// Weak = candidate && !strong → recorded, never shown live, aggregated in wrap-up
```

**Live budget:** ≤ 1 visible `▯` per **90s**, ≤ 1 on screen. Anything else becomes a silent queue item (`gap`, score 0.25–0.45).
**Render:** ledger row of the nearest block; glyph = 6×10px rectangle, 1px `--ghost` stroke, no fill, opacity 0→.6 over 240ms; label `▯ 3초`(ghost) on hover. After 20s unacknowledged → 30% opacity (stays until wrap-up).
**Interplay with `Space`:** a `Space` whose span overlaps a gap **absorbs** it (gap becomes the flag's reason, one Question, origin `human`). The gap is therefore a *passive nudge*; the reflex remains `Space`.
**Adaptive threshold:** `Esc` on a focused `▯` (or `Enter` "이상 없음" in the queue) counts as a false positive; after 2 per session `vad` threshold += 0.1 and strong `durMs` += 1000. Never lowered automatically.
**Wrap-up:** strong unresolved gaps rank mid-queue; weak gaps collapse into **one** item `▯ ×n` with `Enter` = 이상 없음 (clears all, trains).

### 6.9 Amber dot budget (≤ 1 per 2 min)

The amber dot (6px `--flag` + 3px `--flag-bg` halo, in the ledger) is the AI's only "please look" signal.

```ts
class AmberBudget {
  private last = -Infinity;
  take(now:number, score:number): boolean {
    if (now < 90_000) return false;          // warm-up: diarization/roster still learning
    if (score < 0.6) return false;           // risk threshold
    if (now - this.last < 120_000) return false;
    this.last = now; return true;
  }
}
```

- Candidates (`risk`, `who`) are buffered in 6s windows; only the highest score in a window may take the token.
- Candidates that lose are **silently queued** for wrap-up (rank by score) — no dot, no sound, no count.
- Human `Space` ⚑, gaps `▯` and revision ticks do **not** consume the budget.
- The dot does not pulse. 240ms fade-in, 20s later fades to a hollow `--ghost` ring (still in queue). Hover shows a one-line gist (`부정? 마주쳤/맞으셨`).
- Combined global attention cap: amber dot + `▯` + ticks ≤ 5 distinct marks per viewport; additional proposals queue.

### 6.10 Composer (Pilot steering)

Opened by `Enter` in listening mode (when no input is focused). A single underline input in the spine text column, directly **below the tail** (120ms fade, 4px rise); the tail keeps flowing above it. `Esc` closes; `Enter` commits and closes. IME-safe.

**Deterministic grammar** — a sigil is recognized only as the first non-space character of the line. Escape with `\` to type it literally. No LLM is involved in parsing.

```ts
const SIGIL = /^\s*([@\/!\-])(?:\s|(?=\S))/;   // '-' requires a following space; '@' '/' '!' do not

parseComposer(line: string, ctx: { focus?: Question; lastBlockId: string; roster: Person[] }): Command

'@이름'                  → { type:'bind',  who: matchRoster(이름) ?? newPerson(이름), target }   // sets speaker of target; creates attendee if no match
'@이름 텍스트'            → { type:'say',   who, text, locked:true }                              // human-attributed utterance ●
'/안건 텍스트'            → { type:'topic', text }                                                // new topic head here
'/안건 N'                 → { type:'topic', jump:N }                                              // focus agenda item N
'/결정 텍스트'            → { type:'decision', text, locked:true }
'/용어 a=b'               → { type:'term',  heard:a, fixed:b }                                    // glossary rule (v1 §9)
'/화면'                   → { type:'projection', open:true }                                      // open 2nd-screen agenda view
'!텍스트'                 → { type:'lock',  text, target }                                        // replaces the disputed span with a locked fact ●
'- [@이름] 텍스트'        → { type:'todo',  owner?, text, locked:true }
(no sigil) 텍스트          → { type:'note',  text, locked:true }                                    // free note, ● block at the tail
```

- `target` resolution (fixed order): focus Question → most recent unresolved ⚑ → last settled block.
- **Echo line** (the determinism guarantee): while typing, a 12px ghost line under the input states the exact action: `→ 화자 · 민수`, `→ 안건`, `→ 결정 ●`, `→ 사실 고정 ● · 14:03 …마주쳤어요`, `→ 할 일 · 지영`. If it doesn't match what the human intended, they see it before `Enter`.
- **Completion:** one inline ghost completion (v1 ghost style): after `@` the best roster prefix; after `/` the verb (`안건 결정 용어 화면`). `Tab` accepts (native Tab otherwise).
- Every Composer result is `●` and locked. Undo with `⌘Z` for 10s after commit (also accessible from the ledger label).

### 6.11 Listening-mode keymap

Applies on `live` when no text input is focused (the Composer, drawer popover and name inputs capture keys when open).

| Key | Effect |
|---|---|
| `Space` | ⚑ flag at T−8s (toggle within 1.2s); merges with an overlapping Question |
| `1`–`9` | Resolve the Focus Question with option *n*; with no Focus Question: set current tail speaker to roster *n* (rail digits bright) |
| `Enter` | Open Composer |
| `Esc` | Dismiss Focus Question → close popover → close drawer → previous screen |
| `⌘Z` / `Ctrl+Z` | Undo last human action (flag, digit, composer command, revision apply) |
| `F1` | Replay last 3s (or 3s of the Focus Question anchor) |
| `End` | Re-attach tail-follow |
| `Tab` | In Composer: accept completion. Otherwise native focus move |

Cost of the interventions (budget targets):

| Intervention | Keys | Time |
|---|---|---|
| Clear meeting | 0 | — |
| Something sounded wrong | `Space` | ~0.3s |
| …and the alternate is shown | `Space` → `1`/`2`/`3` | ~1.5s |
| Wrong speaker | `Space` → roster digit (or just the digit if the `who` dot is live) | ~1s |
| Distant voice missed (`▯` or not) | `Space` (resolved in wrap-up) | ~0.3s live |
| Fix with own words | `Enter` → `!마주쳤어요` → `Enter` | ~4s |
| Steer structure | `Enter` → `/안건 …` or `/결정 …` | ~3s |

Mouse parity: every action has a real `<button>` target (ticks, ledger options, rail names, `끝내기`). Keyboard is the fast path, never the only path.

---

## 7. Interaction rules summary

- IME safety: ignore `keydown` while `isComposing || keyCode===229`.
- Focus: `live` focuses the document body (keymap active); `Enter` moves focus to the Composer; closing returns focus to body. Clicking blank paper refocuses body.
- A11y: tail `aria-live="off"`; settled blocks announced `polite` in 5s batches; Questions `role="status"` once; digits/keys documented via `aria-keyshortcuts`; tick = `<button aria-label="수정 제안 1건, 눌러 적용">`.
- Reduced motion: all durations → ~0 (opacity swaps stay instant).

---

## 8. `wrap` — ranked 60s queue

Replaces the fixed 3 cards. Same screen mechanics as v1 확인 (560px column, 1px `--accent-line` at page top draining left→right over 60s, silent timer).

### 8.1 Queue construction

```ts
rank(q) = 100*(q.origin==='human')   // ⚑ always first
        +  60*(q.kind==='risk' && q.revisionClass==='semantic')
        +  50*(q.kind==='risk')       // numbers, dates, negation, decision verbs
        +  35*(q.kind==='who')
        +  25*(q.kind==='gap' && q.strong)
        +  10*(q.kind==='term')
        +  q.score;                   // 0..1 tie-break, then chronological
```

- Cap **9** items (human ⚑ always included, then top by rank). Weak gaps collapse into one `▯ ×n` item at the end. Overflow items resolve silently as `○`; minutes meta shows `AI 추정 n`.
- If the queue is empty → the screen is skipped: `끝내기` goes straight to `minutes` (Zero-HITL).

### 8.2 Card

Header: `확인` left, `0 / n` mono ghost right. One **active** card; the rest are one-row collapsed (pending 45%, done `✓ · time · pick`). Active card (`--surface`, 24px padding, `--r-md`, no border):

1. Kicker: 6px dot (`--flag` for ⚑/risk, else `--ghost`) + mono time + type word (`북마크` `부정` `화자` `겹침` `용어`).
2. Context sentence (20px/1.5/600) with the suspect span on `--flag-bg`.
3. Option chips (32px pills, `--raised`), numbered: `1 마주쳤어요`, `2 맞으셨어요`, `3 직접…`. `recommended` chip has a 1.5px `--accent` underline. `who` options = roster `n 이름`. `직접…` opens an inline underline input with `!` prefilled.
4. Footer: left `▶ 3초`, right `확인 Enter` pill (36px).

Audio **auto-plays once for 3s** on activation (`Esc` stops it; `F1` replays).

### 8.3 Wrap keymap

| Key | Effect |
|---|---|
| `1`–`9` | Pick option *n* → resolves and advances (single key per item) |
| `Enter` | Accept `recommended` (or option 1) and advance |
| `Space` | Skip (leave `○`/⚑ as is) and advance |
| `F1` | Replay 3s |
| `←` / `Esc` | Back to live |

After the last item: `건너뛰고 바로 요약` is replaced by the primary `회의록 완성`. At timer 0 nothing happens; the primary is simply shown. Resolved ⇒ ◐; typed ⇒ ●.

---

## 9. Transcript drawer `자막` (reference, read-only)

Unchanged from v1. Collapsed by default. `position:fixed; top:48px; right:0; bottom:0; width:360px; background:--surface; border-left:1px solid --hair`; slides by `translateX` 360ms. Header: `자막` + 5px live dot (`--accent`, breathing). Lines: `mono time · speaker` over 15px text; timestamp click plays 3s.
- **Hover-freeze:** while the pointer is inside (or a popover is open) incoming lines queue; dot → `--ghost`; flush on leave. Autoscroll only when at bottom.
- **Misheard terms:** dotted `--flag` underline on `--flag-bg` @ 70%; hover → full `--flag-bg`.
- **1-click fix:** click term → 248px `--raised` popover (`--r-md`, `--shadow-float`), input prefilled + `↵`. Enter applies to all past lines, spine blocks, minutes, ghost candidates and future lines. Applied terms `--accent-soft`; footer lists `old → new`. Empty/unchanged removes the rule. `Esc` dismisses. (Equivalent to `/용어 a=b`.)

---

## 10. `minutes` — the frozen living page

Same 3-zone grid, tail removed. Top: bar `←` left; `복사`, `내보내기` right. Document order: meta line (12px muted: date · duration · names · `AI 추정 n`) → title 28px → sections with 12px muted labels, 0.04em tracking, no rules: `요약` (3 LLM bullets, ○ unless locked) → `결정` → `할 일` → `기록` (the spine, chronological).

- All provenance glyphs `○ ◐ ●` visible; `↻` ghost in the ledger with revert; locked spans underlined; unresolved ⚑ shown as `⚑` + `○`.
- Pending surface revisions are applied at freeze; semantic ones only via queue decisions.
- Each timestamp is a button `13:40 ▶` (▶ 60%, 10px; hover accent): plays 3s source audio via the audio pill.
- `복사` → `복사됨` for 1.4s (no toasts).

---

## 11. Projection — 2nd-screen Agenda view

Opened with `/화면` (Composer) or the ghost `화면 띄우기` link on `ready` (only when an agenda exists). `window.open('/?view=agenda')`, state mirrored by `BroadcastChannel('sokgisa.projection')`. Read-only, no cursor, no inputs, no hotkeys, no raw transcript (public display never shows unverified speech).

### 11.1 Layout (16:9, light only)

```css
.proj{ background:var(--paper); padding:7vh 7vw; display:grid; grid-template-columns:5fr 7fr; column-gap:6vw; }
.proj .clock{ position:fixed; top:4vh; right:4vw; font:14px var(--font-mono); color:var(--ghost); }
```

- **Left — agenda:** numbered list. Done: `--ghost` + `✓` accent, 26px. **Now:** 40px/650 ink, 2px `--accent` underline offset 8px. Next: 26px `--muted`.
- **Right — current topic:** `결정` label (14px muted, tracking .04em) then decision lines at 32px/1.5 ink; below `할 일` label and rows `owner  text` at 22px. When the topic changes, the right column crossfades (360ms); the left only moves the underline.
- Empty topic: right column is blank (no prose). Whole screen has ≤ 3 distinct hues: ink, sage, ghost.
- Agenda source: `seed.agenda` if present; otherwise LLM-detected topic heads. `/안건 N` jumps `now`.

### 11.2 Message contract

```ts
type ProjectionState = {
  v:2; elapsedMs:number;
  agenda:{ id:string; title:string; state:'done'|'now'|'next' }[];
  decisions:{ id:string; agendaId:string; text:string; shown:boolean }[];
  todos:{ id:string; agendaId:string; owner?:string; text:string }[];
};
```

### 11.3 Public-safety rule (silence = consent, Space = veto)

- A decision is *drafted* (`shown:false`, not drawn) on detection. It becomes **shown** when: (a) it is `◐/●`, **or** (b) 45s pass with **no** ⚑ or open Question touching it. A `Space`/Question inside that window holds it back (`shown:false`) until resolved. Auto-promoted decisions stay `○` in the minutes.
- Todos are shown only after the same 45s rule, or on `/` `-` commit.
- Revisions of shown text never auto-apply on the projection; they are re-sent as a crossfade only if the change is `surface`.

---

## 12. Components (quick contracts)

| Component | Contract |
|---|---|
| `RosterRail` | `{ people:{n:number; name:string; bound:boolean}[]; activeId?:string; digitsBright:boolean }` |
| `Spine` | `{ blocks:Block[]; tail:TailState; anchorMode:'follow'\|'detached' }` |
| `Row` | CSS grid `--cols` (§3.1); children `ts mark text rev ledger` |
| `Tail` | token queue + smoother; emits `onSettle(blockDraft)` |
| `LedgerItem` | `{ kind:'label'\|'flag'\|'ask'\|'gap'\|'rev'\|'options'; …}`, always `position:absolute` inside `.ledger` |
| `RevTick` | `{ blockId; lineIndex; diff; class:'surface' }`; only for on-screen surface revisions |
| `Composer` | `parseComposer()` (pure) + echo line |
| `QuestionFocus` | selects the single digit-owner per §6.5 |
| `WrapQueue` | `rank()` + card |
| `ProjectionView` | `ProjectionState` subscriber |

```ts
type Prov = 'ai'|'half'|'lock';                      // ○ ◐ ●
type Block = {
  id:string; t:number; spk:string|null; text:string; prov:Prov;
  kind:'utterance'|'topic'|'decision'|'todo'|'note';
  owner?:string; agendaId?:string;
  locked:{ start:number; end:number }[];             // human spans
  flags:{ t0:number; t1:number }[];
  rev?:{ id:string; class:'surface'|'semantic'; to:string; applied:boolean; reverted:boolean };
};
type Person = { n:number; name:string; clusterIds:string[]; email?:string };
type Rules = Record<string,string>;                  // glossary; render-time (never mutate stored transcript)
```

STT adapter contract (all providers normalize to this; UI is provider-agnostic):

```ts
type SttEvent =
  | { type:'interim'; t0:number; text:string; spk?:string; conf?:number }
  | { type:'final';   t0:number; t1:number; text:string; spk?:string; conf?:number; words?:{w:string;t0:number;t1:number;conf:number}[] }
  | { type:'vad';     t0:number; t1:number; p:number }
  | { type:'overlap'; t0:number; t1:number; p:number };
type SttProvider = 'soniox-stt-rt-v6'|'elevenlabs-scribe-v2'|'gpt-4o-transcribe'|'local-nemotron3-diar+cohere-transcribe-2'|'qwen3-asr-1.7b';
// capabilities probed at connect: { diarization:'native'|'external'|'none'; interim:boolean; nbest:boolean }
```

---

## 13. Anti-clutter constraints (hard rules)

- **No** hotkey legend, footer bar, tutorial text, empty-state sentences. The only key hints: roster ordinals (functional), `확인 Enter` kbd on the wrap pill.
- **No** toasts, badges, counters on the live page. Inline state changes only.
- **No** boxes or borders around blocks, ledger or sections. Only the three hairlines in §2.
- **No** amber except: ⚑ (human), the budgeted ask-dot, misheard terms, wrap-up kicker.
- **No** more than 4 top-bar elements; no more than one filled accent button per screen.
- **No** pure black/white backgrounds, neon, gradients, glassy shadows. Shadow only on the popover.
- **Word budget** per screen ≤ ~12 UI words excluding user content. Labels: `붙여넣기 시작 지난 회의와 같이 참석 안건 용어 자막 끝내기 확인 회의록 완성 복사 내보내기 3초 결정 할 일 요약 기록`.
- A new feature must prove it can stay invisible until relevant, or it is not added.

---

## 14. Round-2 edge-case resolutions (index)

| # | Question | Resolution | Where |
|---|---|---|---|
| 1 | Pre-flight without a form wall | One paste field; `시작` always enabled (skip = 1 click / `Enter`); parse never blocks; every seed is also learned live (self-intro binding, topic detection, `@ /안건 /용어`) | §5 |
| 2 | Gap `▯` false positives | Silent unless 3 signals agree and ≥ 3s; ≤ 1 per 90s; ghost-only, no amber, no focus; absorbed by `Space`; adaptive threshold; weak gaps aggregated in wrap-up | §6.8, §6.6 |
| 3 | Off-screen revision transparency | Surface revisions: silent apply when off-screen, 2×16px sage tick when on-screen (click or fold to apply, reflow-neutral); semantic revisions never auto-apply, go to Question pipeline; persistent `↻` ledger mark with revert | §6.4 |
| 4 | Margin ledger vs. calm | Hanging labels only, `contain:size` cells (cannot affect spine height), ≤ 1 item/block, ≤ 14 chars, ghost color, 3 hairlines total, rail text-only, ○ hidden live | §3.3, §6.1, §6.7 |
