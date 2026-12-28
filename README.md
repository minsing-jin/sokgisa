# Sokgisa Copilot (v2)

**Living Minutes + Zero-HITL LLM Steering Companion**  
*오픈소스(MIT) · 100% 봇리스(Bot-free) · 2026 한국어 SOTA STT 지원*

> **핵심 본질:** SOTA STT도 회의실 원거리 발화·말 겹침·화자 교체·치명적 의미 반전(`마주쳤어요 → 맞으셨어요`)에서는 물리적으로 무너진다.  
> **Sokgisa Copilot**은 평온한 구간에서는 **0타(Zero-HITL)** 로 실시간 구조화 회의록(Living Minutes)을 자동 작성하고, AI가 틀린 순간에만 속기사가 **1~2초 최소 입력**으로 LLM을 조향(Steer)하는 컴패니언이다.

## 문서

- [`ESSENCE.md`](./ESSENCE.md) — 문제 설정과 v2 본질
- [`LESSONS.md`](./LESSONS.md) — 글로벌 시장 실패 사례, `whisper base` vs `large-v3-turbo` 실측 감사, 2026 한국어 SOTA 벤치마크, Claude Sonnet 5.5와의 UX 토론 기록
- [`DESIGN_SYSTEM.md`](./DESIGN_SYSTEM.md) — Claude Sonnet 5.5가 설계한 v2.0 디자인 시스템(따뜻한 종이 톤, 3영역 편집 레이아웃, Stillness Law, Off-screen Revision, Gap Detector, Amber Budget)
## 2026 다국어 SOTA STT 라우터 & A/B 테스트

단일 벤더에 종속되지 않고 언어·코드스위칭·보안 정책에 따라 상용 SOTA API를 자동 라우팅합니다(`src/services/sttRouter.ts`).

| 조건 | 우선 라우팅 순서 |
|---|---|
| **다국어 자동 · 한/일/중 (`auto`, `ko`, `ja`, `zh`)** | **Soniox `stt-rt-v6`** (한국어 4.2% CER · 실시간 화자분리) → ElevenLabs `Scribe v2` → OpenAI `gpt-4o-transcribe` → Deepgram `Nova-3` → Web Speech |
| **영어 · 유럽어 (`en`, `es`, `de`, `fr`)** | **Deepgram `Nova-3`** (최저 확정 지연 + 화자분리) → Soniox `stt-rt-v6` → OpenAI `gpt-4o-transcribe` → ElevenLabs `Scribe v2` → Web Speech |
| **로컬 보안 모드 (`local-only`)** | 사내 로컬 WebSocket (`WhisperLiveKit` / `Nemotron-3-Diarization` + `Qwen3-ASR` / `Cohere Transcribe 2`) |
| **실시간 A/B Shadow 비교** | 동일한 라이브 오디오 스트림에 두 상용 엔진을 병렬 연결해 신뢰도·지연·샘플을 실시간 비교 |

## 최소 인지 자원 HITL 조향 UX

- **`준비` (선택, 20초 프리플라이트):** 초대장·`민수 지영 / 안건` 한 줄 붙여넣고 `Enter` (비워두면 즉시 스킵).
- **실시간 LLM 컴패니언 + Focus Question (`src/engine/minutesRefiner.ts`):**
  - 음향 점수가 높아도 문맥상 말이 안 되는 ASR 오인식·의미 반전을 LLM이 블라인드로 탐지해 여백에 **`1 후보A` `2 원문`** 으로 자동 제시 → **글 전체를 읽지 않고 숫자 `1` 한 타**로 교정(과거+미래 용어집 자동 반영).
  - 정제된 문장은 화면에서 움직이지 않고 우측 2×16px 세이지 틱(Off-screen Revision)으로만 제안.
- **회의 중 1초 조향:**
  - **`Space`**: 반응 지연을 보정한 **T−8초 역산 `⚑` 플래그**.
  - **`1`–`9`**: Focus Question 열림 시 1타 교정, 평소에는 현재 live tail 화자 전환(과거 확정 블록 보호).
  - **본문 1클릭 수정:** 메인 회의록의 어떤 단어나 화자 이름도 클릭 1번으로 즉시 교정(`⌘Z` 되돌리기).
  - **`Enter`**: 1줄 결정론적 Composer(`@화자`, `/안건`, `/결정`, `/용어 a=b`, `!사실 고정`, `- @담당 할 일`, `-- 제외`).
- **블라인드 오디오 파일 스트리밍 테스트:** 미리 전사한 가짜 데모 JSON을 쓰지 않고, 설정의 **`오디오 파일 테스트`** 로 임의의 실제 오디오를 Web Audio `MediaStream`에 실어 상용 STT 라우터로 실시간 검증 가능.
- **종료 직후 (`확인` → `회의록`):** 영향도 상위 최대 7개만 `▶ 3초` 원음 확인 → `○ / ◐ / ●` 출처 잉크 · 검증률(%) · **안건별 / 시간순** 전환 및 Markdown 복사/내보내기.
```bash
bun run test
bun run build
```

## 라이선스

[MIT](./LICENSE)
