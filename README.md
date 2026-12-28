# Sokgisa Copilot (v2)

**Living Minutes + Zero-HITL LLM Steering Companion**  
*오픈소스(MIT) · 100% 봇리스(Bot-free) · 2026 한국어 SOTA STT 지원*

> **핵심 본질:** SOTA STT도 회의실 원거리 발화·말 겹침·화자 교체·치명적 의미 반전(`마주쳤어요 → 맞으셨어요`)에서는 물리적으로 무너진다.  
> **Sokgisa Copilot**은 평온한 구간에서는 **0타(Zero-HITL)** 로 실시간 구조화 회의록(Living Minutes)을 자동 작성하고, AI가 틀린 순간에만 속기사가 **1~2초 최소 입력**으로 LLM을 조향(Steer)하는 컴패니언이다.

## 문서

- [`ESSENCE.md`](./ESSENCE.md) — 문제 설정과 v2 본질
- [`LESSONS.md`](./LESSONS.md) — 글로벌 시장 실패 사례, `whisper base` vs `large-v3-turbo` 실측 감사, 2026 한국어 SOTA 벤치마크, Claude Sonnet 5.5와의 UX 토론 기록
- [`DESIGN_SYSTEM.md`](./DESIGN_SYSTEM.md) — Claude Sonnet 5.5가 설계한 v2.0 디자인 시스템(따뜻한 종이 톤, 3영역 편집 레이아웃, Stillness Law, Off-screen Revision, Gap Detector, Amber Budget)

## 2026 한국어 SOTA STT 플러그인

| 엔진 | 역할 | 실측 지표 |
|---|---|---|
| **Soniox `stt-rt-v6`** | 실시간 스트리밍 API #1 | 한국어 CER **4.2%**, 확정 지연 **27ms**, 실시간 화자분리 |
| **ElevenLabs `Scribe v2 Realtime`** | 실시간 스트리밍 API #2 | 한국어 CER **4.5%** |
| **OpenAI `gpt-4o-transcribe`** | 고정밀 BYOK API | 한국어 CER **4.9%** + 동적 용어 프롬프트 |
| **로컬 SOTA (`WhisperLiveKit` / `Nemotron-3-Diarization` + `Cohere Transcribe 2` / `Qwen3-ASR`)** | 사내 기밀 · 망분리 | 로컬 WebSocket (`ws://127.0.0.1:8000/asr`) |
| **Web Speech / Demo (`large-v3-turbo`)** | 무료 즉시 체험 | API 키 없이 바로 시작 |

## Zero-HITL + 1초 조향 UX

- **`준비` (선택, 20초 프리플라이트):** 초대장·`민수 지영 / 안건` 한 줄 붙여넣고 `Enter` (비워두면 즉시 스킵).
- **회의 중 (Listening Mode):**
  - **아무것도 안 눌러도** 중앙 스파인에 시간순 회의록, 우측 여백(Margin Ledger)에 `결정`/`할 일` 자동 정리.
  - **`Space`**: 반응 지연을 보정한 **T−8초 역산 `⚑` 플래그**.
  - **`1`–`9`**: 상단 화자 레일과 연동된 **클러스터 단위 화자 지정**.
  - **`Enter`**: 하단 1줄 결정론적 Composer 열기 — 일반 글자(`●` 0ms 확정 사실), `@화자`, `/안건`, `/결정`, `/용어 a=b`, `!사실 고정`, `- @담당 할 일`, `-- 제외`(프리뷰 후 적용).
  - **`자막`**: 호버 시 자동 정지 + 1클릭 과거·미래 용어 일괄 치환.
  - **`⌘Z`**: 최근 인간 조작 즉시 되돌리기.
- **종료 직후 (`확인`):** 플래그·누락·결정·고유명사·미확인 화자 중 영향도 상위 **최대 7개**만 `▶ 3초` 원음으로 확인.
- **완성된 회의록:** `○`(AI 초안) · `◐`(검증 완료) · `●`(인간 확정, LLM 수정 불가) 출처 잉크, **안건별 / 시간순** 2차 뷰 전환, 모든 줄 클릭 원음 재생, 검증률(%) 포함 Markdown 복사/내보내기.

## 실행 및 검증

```bash
bun install
bun run dev
```

```bash
bun run test
bun run build
```

## 라이선스

[MIT](./LICENSE)
