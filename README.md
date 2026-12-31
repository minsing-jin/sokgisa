# Sokgisa Copilot (v4)

**Agentic Live Meeting Minutes + Real-Time Steering Chat**  
*오픈소스(MIT) · 100% 봇리스(Bot-free) · 2026 다국어 SOTA STT 라우터*

> **핵심 본질:** 켜놓고 말하면 AI가 실시간으로 **안건별 회의록·핵심 결정·할 일**을 정리하고 백그라운드 에이전트가 오타를 계속 검수한다. 사람은 단어 하나하나를 쫓아 고치는 대신, 옆의 **실시간 Steering 채팅으로 자연어 지시만 내려** 못 들은 원거리 발언·오인식·결정 변경·Mermaid 구조도를 즉시 반영한다.

## 문서

- [`ESSENCE.md`](./ESSENCE.md) — 문제 설정과 v4 본질
- [`LESSONS.md`](./LESSONS.md) — 글로벌 시장 실패 사례, `whisper base` vs `large-v3-turbo` 감사, 2026 SOTA 벤치마크, UX 토론 기록
- [`DESIGN_SYSTEM.md`](./DESIGN_SYSTEM.md) — 따뜻한 종이 톤 미니멀 디자인 시스템

## 2026 다국어 SOTA STT 라우터 (`src/services/sttRouter.ts`)

| 우선순위 | 엔진 | 핵심 강점 |
|---|---|---|
| **1순위 (종합 SOTA)** | **AssemblyAI `STT-3.7-Realtime`** | 원거리 다화자 회의 화자분리 **6.30% DER (1위)** · 한국어 포함 32개 언어 단일 스트림 코드스위칭 · 단어 단위 화자 분리 |
| **2순위** | **ElevenLabs `Scribe v3 / v2`** | NOTSOFAR 화자분리 **9.63% DER** · 한국어 4.5% CER |
| **3순위** | **Soniox `stt-rt-v6`** (한/일/중) · **Deepgram `Nova-3`** (영/유럽) | 한국어 저비용(4.2% CER) / 영·유럽 저지연(60ms) |
| **대안 / 보안** | **OpenRouter Audio** · **OpenAI `gpt-4o-transcribe`** · **로컬 WS (`WhisperLiveKit`)** | 원키 멀티모달 스트리밍 · 망분리 온프레미스 · 실시간 A/B Shadow 비교 |

## v4 UX: 실시간 정리 + 1초 자율 Steering

- **좌측 메인 — 살아있는 구조화 회의록 (`LiveMinutesView`):**
  - **핵심 결정 · 할 일** 과 **안건별 요점** 이 실시간으로 정리되며, 백그라운드 검수 에이전트가 오인식을 자동 보정 (`↻`).
  - 어느 불릿이나 클릭하면 **원문 전사 근거**가 펼쳐지고, 앞의 시간(`00:47 ▶`)을 누르면 **로컬 3초 원음**이 즉시 재생.
  - 출처 잉크 구분: `○` AI 초안 · `◐` 자동/사후 검수 · `●` 인간 Steering 확정(LLM 임의 변경 금지).
- **우측 — 실시간 Steering 채팅 (`SteeringChat`):**
  - *"방금 맞으셨어요 아니고 마주쳤어요야"* → 해당 불릿 수정 + 과거/미래 용어집 자동 등록 + 1.6초 하이라이트 플래시
  - *"멀리서 김팀장이 예산 2억 보류 반대했어"* → 원음에 없는 원거리 발언을 해당 안건·결정에 `●` 확정 추가
  - *"지금 논의한 구조 mermaid로 그려줘"* → 회의록 안에 Mermaid 구조도 슬롯 즉시 생성
  - 잘못 반영됐을 땐 **`⌘Z`** 즉시 되돌리기.

## 실행 및 검증

```bash
bun install
bun run dev
```

```bash
bun run test
bun run build
```

## 호스팅 (Cloudflare Workers)

**내 API 키를 넣는 방식(BYOK)은 영구 무료입니다.** 호스팅 버전의 유료 플랜은 서버 키를 쓰는 사람만 대상입니다.

로컬에서 배포본과 같은 런타임으로 실행:

```bash
# .dev.vars (커밋 금지)
# ASSEMBLYAI_API_KEY=...
# MYPROXY_API_KEY=...
# PADDLE_WEBHOOK_SECRET=...
bun run build
bunx wrangler dev --port 8787   # http://127.0.0.1:8787  (소개 페이지: /about.html)
```

배포:

```bash
bunx wrangler secret put ASSEMBLYAI_API_KEY
bunx wrangler secret put MYPROXY_API_KEY
bunx wrangler secret put PADDLE_WEBHOOK_SECRET
bunx vite build && bunx wrangler deploy
```

결제(Paddle)는 `wrangler.jsonc` 의 `PADDLE_CLIENT_TOKEN`, `PADDLE_PRICE_*`, `PADDLE_PORTAL_URL` 에 샌드박스 값을 넣으면 켜집니다.
웹훅 주소는 `/api/paddle/webhook`, 이벤트는 `transaction.completed` 와 `subscription.canceled` 입니다.
각 가격은 Paddle 에서 최대 수량 1로 만드는 것을 권장합니다.

## 라이선스

[MIT](./LICENSE)
