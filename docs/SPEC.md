# SPEC — g2-live-captions

Status: **DRAFT, awaiting owner approval + Codex review. No implementation until approved.**
Code in `src/` is interface stubs only (types, constants, pure helpers that encode spec rules).
Audience: agents. Optimize for precision, not prose. Owner does not read code.

## 1. Goal / scope

Replace IRIS on Even G2 with an app where the owner picks the AI model, base URL and key.

Must (MVP):
- R1 Live Japanese captions on glasses, latency target < 1.5 s from speech to partial text.
- R2 On-demand AI output (answer draft / summary / rephrase) from recent transcript, streamed to glasses.
- R3 LLM = any OpenAI-compatible endpoint; model name, base URL, key, API style user-settable. **Core requirement.**
- R4 STT endpoint/model/key user-settable, separate from LLM.
- R5 Keys stored only on the phone (`bridge.setLocalStorage`); never in repo, logs, glasses, URLs.
- R6 Every failure visible on glasses status line within 2 s; details on phone.
- R7 Bounded cost: no unbounded retries; capped context and output tokens.
- R8 Survive background/lock/resume without app restart.
- R9 Polished UI on glasses and phone (see §6, §7).

Non-goals (MVP): always-on translation, saving transcripts/meeting notes, store release, multi-user, relay server.

## 2. Platform facts (Even Hub, verified 2026-12)

| Item | Fact |
|---|---|
| App | Vite+TS web app in Even phone app WebView; glasses = display/input |
| SDK | `@evenrealities/even_hub_sdk` 0.0.16; `waitForEvenAppBridge()` |
| Mic | `audioControl(true, Glasses|Phone)`; `onEvenHubEvent.audioEvent.audioPcm` Uint8Array PCM 16 kHz s16le mono; glasses mic only after `createStartUpPageContainer`; `speakerRole` self/other/unknown |
| Display | 576×288, 4-bit green, fixed font, top-left align, ≤8 text containers, exactly 1 `isEventCapture:1`, ≤1000 chars create/rebuild, ≤2000 `textContainerUpgrade`, line height 27 px |
| Font | pretext metrics: CJK full-width 20 px (~28/line). Missing glyphs have advance 0 (e.g. ⚠ U+26A0). Every fixed UI string must pass a glyph test |
| Input | CLICK 0, SCROLL_TOP 1, SCROLL_BOTTOM 2, DOUBLE_CLICK 3, LONG_PRESS 9/10; missing eventType = CLICK |
| Network | fetch/XHR/WS allowed; `app.json` network whitelist of full origins + server CORS required |
| Lifecycle | JS/WS/audio may stop on background/lock |
| Dev run | Developer Mode → `npm run dev -- --host` → `evenhub qr` → Even Hub tab Scan QR |
| Install | `evenhub pack` → dev portal Private build → Me → Apps → Private builds |

## 3. Stack decision (policy: maintained OSS first, minimal own code)

Selection criteria: official or widely used, release within last 6 months, few deps, browser support, covers the need so we write less. Versions pinned exactly; Dependabot weekly.

| Need | Choice | Version (published) | Replaces own code | Rejected |
|---|---|---|---|---|
| Even platform | `@evenrealities/even_hub_sdk`, `evenhub-cli`, `evenhub-simulator` | 0.0.16 / 0.3.1 (2026-12-04) / 0.9.5 | — | — |
| Text width on glasses | `@evenrealities/pretext` (official metrics) | 0.1.4 | font tables | own tables |
| Live STT | `@deepgram/sdk` listen.v1 (browser WS, auth subprotocol, keepalive, finite `reconnectAttempts`) | 5.23.0 (2026-12-11) | WS client, URL build, msg parsing, backoff | raw WS (own code), OpenAI chunked STT (WAV+VAD own code, worse latency) |
| LLM | `openai` (chat.completions + responses streaming, `baseURL`, `maxRetries:0`, `timeout`, AbortSignal) | 7.74.0 (2026-12-12), 0 deps | SSE parser, request builders, retry | fetch+own SSE, Vercel AI SDK (larger, extra abstraction) |
| Settings schema | `zod` | 4.6.7 (2026-12-12) | validation + migration | hand validation |
| Phone UI | `@ionic/core` web components (native iOS/Android look, inputs, toggles, segments, toasts, dark mode) | 9.1.0 (2026-12-11) | CSS/components | Web Awesome 3.16 (good, less mobile-native), Pico 2.1 (stale 2025-03), Shoelace (stale), even-toolkit (stale 2026-06) |
| Build/test | Vite 7, TypeScript 5.9, Vitest 3.2 | latest minor | — | — |
| Lint/format | `@biomejs/biome` (one tool, bug-class lint rules) | 2.6.11 (2026-12-12) | — | ESLint+Prettier (2 tools, more config) |
| Deps updates | GitHub Dependabot (npm + actions, weekly) | — | manual upgrades | Renovate (extra app) |

Own code kept (app-specific, no library covers it): key↔origin binding (§8), status arbitration (§6.3), glasses layout/rendering/fit (§6), transcript window (§5), gesture mapping (§6.4), wiring/lifecycle (§9).

## 4. Architecture

```
G2 mic --PCM16k--> WebView app --WS (@deepgram/sdk)--> Deepgram
                       |  <--- partial/final text
                       |--HTTPS stream (openai SDK)--> OpenAI-compatible LLM
                       v
                 glasses: caption | status | AI
                 phone:   settings + live mirror + diagnostics (Ionic)
```
No relay server. Fallback only if an endpoint lacks CORS: thin Cloudflare Worker, swap `baseUrl`.

## 5. Behaviour

- Captions: final segments appended; current partial shown after them; newest at bottom; old lines dropped (no scroll).
- Transcript window for AI: last `contextSeconds` (60) capped at `contextMaxChars` (1500) of finals (+ current partial).
- AI request: system prompt + preset instruction + transcript window. `max_output_tokens` 300. One in flight; new CLICK while answering = cancel.
- Presets (editable on phone, ordered): 回答案, 要約, 言い換え. SCROLL changes selected preset.
- STT reconnect: SDK `reconnectAttempts: 5`, `connectionTimeoutInSeconds: 10`. Browser hides handshake 401 → rely on finite attempts. On give-up: persistent `sttGaveUp` status, no auto retry until LONG_PRESS, settings save, or resume (each resets budget). Successful Results resets attempts.
- LLM: no automatic retry (cost). Timeout 30 s.
- Mic pause (LONG_PRESS): stop audio + close STT stream (`sendCloseStream`) → no billing while paused.

## 6. Glasses UI

### 6.1 Layout (576×288)
| Region | id | y | h | lines | capture |
|---|---|---|---|---|---|
| Caption | 1 | 0 | 143 | 5 | yes |
| Status | 3 | 145 | 31 | 1 | no |
| AI | 2 | 178 | 110 | 3 | no |

### 6.2 Visual rules (polish)
- Caption: speaker marks from `speakerRole`: other = no prefix, self = `> ` dimmed via brightness level if supported else prefix only. Partial text is the last line; no flicker: only send when visible text changes, throttle ≥250 ms.
- Status line left: state glyph + short text (`STATUS_TEXT`, ≤1 line, glyph-tested). Right-aligned info not possible (left-align only) → pad with spaces measured by pretext to show selected preset at line end, e.g. `● 認識中            回答案`.
- AI region idle: hint `タップで回答案` (reflects selected preset). Answering: header-less streamed text, tail-fitted, `…` while streaming. Done: keep answer until next request or 60 s, then back to hint.
- Never show keys, URLs, raw error JSON on glasses.
- All fixed strings in one table; tests: width fits region, every glyph advance > 0.

### 6.3 Status arbitration
Sources mic > stt > settings > llm; severity error > warn > info; error sticky until same source reports recovery. Implemented in `src/status.ts` (`pickStatus`).

### 6.4 Gestures
| Gesture | Action |
|---|---|
| CLICK | ask with selected preset; if answering, cancel |
| SCROLL up/down | previous/next preset |
| LONG_PRESS | mic pause/resume; after `sttGaveUp`, retry |
| DOUBLE_CLICK | exit (`shutDownPageContainer(1)`) |

## 7. Phone UI (Ionic, Japanese labels, follows system dark mode)

Single page, sections:
1. **Live**: status chip (same state as glasses + detail text, e.g. "Deepgram に接続できません。キーと接続先を確認"), caption mirror, last AI answer, mic segment (グラス/スマホ), pause toggle.
2. **AI**: base URL, API style segment (chat / responses), model (free text, required), key (password field with reveal), max output tokens, system prompt (textarea), presets (reorderable list, edit label+instruction), context seconds/chars. "接続テスト" button: 1 minimal request (max 1 token), shows OK / error class.
3. **音声認識**: base URL, model (default nova-3), language (ja), key, "接続テスト" (open+close WS).
4. **情報**: estimated cost per hour/request from settings, version, privacy note (keys stay on this phone).

Rules: inline validation (zod issues mapped to fields); save button disabled until valid; save → toast; key fields never prefilled with the stored key in plain text (show "保存済み" placeholder, empty = keep, per §8); errors human-readable, never raw stack.

## 8. Key ↔ endpoint binding (security)

- `canonicalBaseUrl`: only https/wss, no userinfo/query/fragment, normalized, no trailing slash; invalid → no key.
- Key saved with `keyOrigin` = origin of canonical baseUrl at entry time.
- `credentialFor(endpoint)` returns key only if stored baseUrl is canonical and origin === keyOrigin.
- `applyEndpointEdit`: origin change + empty key field → drop old key.
- STT and LLM keys in separate typed objects; tests cover swap/edit cases.
- SDK clients constructed per request/session from `credentialFor` + canonical baseUrl only.

## 9. Lifecycle

Start: bridge → load settings → create page → start mic → STT. Resume: rebuild page, restart STT with fresh budget, keep transcript. Background/lock: stop audio + STT (no billing). Exit: close all, `audioControl(false)`.

## 10. Cost (public prices 2026-12)

STT Deepgram Nova-3 streaming $0.0048/min ≈ $0.29/h ($200 free credit on signup). LLM per call (2k in/200 out): gpt-6-luna ≈ $0.0003, gpt-6.3-astra ≈ $0.024. Relay: none.

## 11. Acceptance (device)

A1 captions appear for Japanese speech; A2 CLICK streams answer; A3 change model/baseURL on phone, next CLICK uses it; A4 wrong STT key → `sttGaveUp` within 60 s, no further connects; A5 change LLM baseURL origin without re-entering key → "キーが必要" status, no request sent; A6 lock 1 min + unlock → captions resume; A7 pause → no STT traffic.

## 12. Open questions

Q1 Japanese glyph coverage on real firmware (metrics say yes). Q2 nova-3 `language=ja` streaming quality (fallback nova-2). Q3 OpenAI CORS from Even WebView. Q4 whitelist enforcement in QR dev mode. Q5 captions during lock (likely impossible; resume only). Q6 brightness levels per text container (for speaker dimming).
