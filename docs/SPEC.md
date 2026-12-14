# SPEC v2 — g2-live-captions

Status: **DRAFT v2, awaiting owner approval + Codex review. No implementation until approved.**
Audience: agents. Owner does not read code. `src/`/`test/` are pre-v2 interface stubs; only §8 key binding and §5.5 status helpers stay as is, the rest is rewritten to this spec after approval.

## 0. Direction (owner decisions)
- Reproduce the functionality and behaviour of IRIS (Even Hub app) as fully as possible, with a bring-your-own OpenAI-compatible model. Never copy IRIS code, name, logo, icons, images or wording.
- Full feature map: `docs/PARITY.md` (195 IRIS features → phase + approach). This SPEC details P0; later phases get their own SPEC sections before implementation.
- Spec first; maintained OSS first; minimal own code; polished UI; concise English docs; Japanese UI.

## 1. Requirements (P0 = MVP)
- R1 Live captions (ja default) on glasses; speech→partial < 1.5 s.
- R2 Automatic contextual cues during conversation (IRIS-like): answer, follow-up, explain, fact-check, share, advice, recap; silent when nothing useful.
- R3 On-demand quick actions on transcript so far (default: answer the last question).
- R4 LLM = any OpenAI-compatible endpoint from the whitelisted set (§8); model, base URL, key, API style user-set. **Core.**
- R5 STT endpoint/model/key user-set, separate from LLM.
- R6 Keys only on phone; never in repo/logs/glasses/URLs.
- R7 Every failure visible on glasses within 2 s; details on phone. Hard cost caps per session/day.
- R8 Survive background/lock/resume; user's pause persists across lifecycle.
- R9 Modes (built-in + custom), sessions saved locally (transcript + cues), captions-only mode.
- R10 Polished UI on glasses and phone.
P0 parity scope = rows marked P0 in PARITY.md (83). Non-goals for P0: everything P1–P3, any backend.

## 2. Platform facts (Even Hub, verified 2026-12)
| Item | Fact |
|---|---|
| App | Vite+TS web app in Even phone app WebView; glasses = display/input |
| SDK | `@evenrealities/even_hub_sdk` 0.0.16; `waitForEvenAppBridge()` |
| Mic | `audioControl(true, Glasses|Phone)`; `audioEvent.audioPcm` PCM 16 kHz s16le mono; glasses mic only after `createStartUpPageContainer`; `speakerRole` self/other/unknown |
| Display | 576×288, 4-bit green, fixed font, top-left align, ≤8 text + ≤4 image containers, exactly 1 `isEventCapture:1`, ≤1000 chars create/rebuild, ≤2000 upgrade, line 27 px |
| Font | pretext: CJK 20 px. Missing glyph → advance 0 (e.g. U+26A0). All fixed strings glyph-tested |
| Input | CLICK 0, SCROLL_TOP 1, SCROLL_BOTTOM 2, DOUBLE_CLICK 3, LONG_PRESS 9/10; temple and R1 ring same events |
| Network | fetch/XHR/WS; `app.json` network whitelist = full origins **packaged at build time**; server must send CORS |
| Lifecycle | JS/WS/audio may stop on background/lock |

## 3. Stack (maintained OSS first)
| Need | Choice | Version (published) | Rejected |
|---|---|---|---|
| Platform | even_hub_sdk / evenhub-cli / evenhub-simulator | 0.0.16 / 0.3.1 (2026-12-04) / 0.9.5 | — |
| Text width | `@evenrealities/pretext` | 0.1.4 | own tables |
| Live STT | `@deepgram/sdk` listen.v1 | 5.23.0 (2026-12-11) | raw WS; OpenAI chunked |
| LLM | `openai` (chat + responses streaming, `baseURL`, `maxRetries:0`) | 7.74.0 (2026-12-12) | own SSE; Vercel AI SDK |
| Schemas (settings, cue JSON) | `zod` | 4.6.7 (2026-12-12) | hand validation |
| Local DB (sessions, modes) | `dexie` (IndexedDB) | 4.4.7 (2026-10-23) | idb (lower level), localStorage (size) |
| Phone UI | `@ionic/core` | 9.1.0 (2026-12-11) | Web Awesome, Pico (stale), Shoelace (stale), even-toolkit (stale) |
| Build/test/lint | Vite 7, TS 5.9, Vitest 3.2, Biome 2.6.11 | — | ESLint+Prettier |
| Updates | Dependabot weekly | — | Renovate |
Later phases (evaluate when spec'd): Soniox `@soniox/speech-to-text-web` 1.4.0, Tavily `@tavily/core` 1.1.0, offline STT (vosk-browser is stale 2022 → find maintained alternative).
Own code only: key↔origin binding, status arbitration, glasses rendering/layout/paging, cue scheduler, transcript window, gesture state machine, lifecycle wiring.

## 4. Architecture
```
G2 mic --PCM--> WebView app --WS (@deepgram/sdk)--> STT
                   |--HTTPS stream (openai)--> OpenAI-compatible LLM (cues, quick actions)
                   |--Dexie--> sessions/modes on phone
                   v
             glasses (session/captions/start screens) + phone (Ionic)
```
No backend in P0. Backend-dependent IRIS features (calendar proxy, audience Q&A, voice agent endpoint, cloud backup, web app) are P1–P3; decision D2.

## 5. Glasses UI (P0)
### 5.1 Screens
- **Start**: current mode name + hint glyphs. SCROLL cycles modes (incl. "字幕のみ"), CLICK starts, DOUBLE_CLICK exits.
- **Session**: cue area + optional transcript strip + status.
- **Captions-only**: full-height captions with speaker labels, no AI.
- **Actions menu**: list, one item per scroll step.
- **History**: past cues of this session, newest first.
- **Paused**: paused screen, aperture closed.

### 5.2 Session layout (576×288; widths per setting narrow 336 / medium 456 / wide 576, centred)
| Element | Container | Geometry | Notes |
|---|---|---|---|
| Aperture | image 1 | x=548 y=0 28×28 | own bitmap; states listening-speech / listening-silent / no-input / paused |
| Cue icon | image 2 | at cue start, 24×24 | own bitmaps per cue type; replaces aperture slot while cue fresh |
| Cue text | text 1 (capture) | y=0, 4 lines | line 1.. = cue; last line = trigger words (the question/claim) |
| Status | text 2 | y=135, 1 line | `STATUS_TEXT` + selected mode at end |
| Transcript strip | text 3 | y=180, 3 lines (setting: off/3 lines) | whole-word wrap, scrolls by line, new line per sentence, `> ` for self |
Exact geometry finalized in `src/glasses/layout.ts` with tests (no overlap, fits, line counts).

### 5.3 Cue display rules
- New cue does not replace a cue being read: queue (max 3); oldest dropped with count shown.
- Long cue: head-first pages of the cue area; page marker `n/m`; CLICK = next page, CLICK on last page = dismiss. Cues prompted to ≤ 2 lines (~50 ja chars).
- Cue stays until dismissed or 20 s after last page shown (setting), then next queued cue.
- Markdown stripped; essentials only; never keys/URLs/raw errors.
- All fixed strings centralized; tests: width fits, glyph advance > 0.

### 5.4 Gestures
| Context | CLICK | SCROLL up | SCROLL down | DOUBLE_CLICK | LONG_PRESS |
|---|---|---|---|---|---|
| Start | start mode | prev mode | next mode | exit app | — |
| Session | next page / dismiss cue | actions menu | history | — | lens menu (cue controls) |
| Actions menu | run item | prev | next | close | — |
| History | back to live | newer | older | back | — |
| Paused | resume | — | — | end (confirm) | — |
| Captions | — | — | — | end (confirm) | — |
Actions menu items: quick actions (mode-defined, default "直前の質問に答える"), 要約, 一時停止, セッション終了 (confirm CLICK). Lens menu: cues pause 10 min / cues off / resume.

### 5.5 Status arbitration
Sources mic > stt > settings > llm; error > warn > info; error sticky until recovery. `src/status.ts`.

## 6. Cue engine (P0)
- Trigger: on STT utterance end with ≥ 20 new chars since last check, at most every 4 s; skip if cue types all off.
- Input: system prompt (mode) + prep note + running summary (rolling, ≤ 800 chars, updated every 5 min) + transcript window (last 60 s / 1500 chars).
- Output: JSON `{cue: null | {type, text, trigger}}` validated with zod. Use `response_format` json_schema when endpoint supports it (setting), else json_object/prompt; invalid → drop silently, count as error after 3 in a row.
- Question queue: questions detected while a request is in flight are kept (max 3).
- Fact-check only high-confidence false claims; no opinions.
- Quick actions: one request, streamed into cue area, same paging.
- Language: transcript in source language, cues in output language setting (default ja).
- Caps: per-session max LLM calls (default 300) and max output tokens per call (cue 120, action 400); daily cap; on cap → status warn, cues stop, captions continue.
- LLM deadline: `AbortSignal.any([user, AbortSignal.timeout(30 s)])` passed to SDK and kept through stream consumption; cleaned up on finish. No auto retry.

## 7. Modes (P0)
Built-in (own wording): 会話 (meetings: answers, gentle corrections, follow-ups), 傾聴 (one person: few cues), 講義 (define terms, names, recaps, never prompt to speak), 討論 (fallacies, fact-checks), 字幕のみ. Custom: name, purpose line, cue types on/off, silence prompt on/off (default off), recap interval, prep note, quick actions (label + prompt), output language, "保存しない". Reorder by drag. Sessions tagged by mode.

## 8. Providers, keys, whitelist
- Whitelist (packaged): Deepgram (https/wss), OpenAI, OpenRouter, Groq, DeepSeek, Together, Fireworks, x.ai, Google Gemini OpenAI-compat (generativelanguage.googleapis.com), Anthropic OpenAI-compat. Each verified for CORS before release; failing ones removed.
- Base URL UI: provider picker (whitelisted origin + default path) or "その他": origin must be in whitelist; otherwise inline error "この接続先はアプリに登録されていません（追加にはアプリの再ビルドが必要）". Adding an origin = edit `app.json` + `evenhub pack` + reinstall Private build (documented in README).
- `canonicalBaseUrl`, `keyOrigin`, `credentialFor`, `applyEndpointEdit` as implemented (https/wss only, no userinfo/query/fragment; key bound to origin; origin change without new key drops key).
- Test connection buttons: LLM = 1 request max 1 token; STT = open + close stream.

## 9. STT recovery
- SDK `reconnectAttempts: 5` is not enough (SDK resets its counter after 5 s uptime regardless of Results). App budget: a "failed cycle" = connection that closes without any Results. Give up after 5 consecutive failed cycles or 60 s without Results while recording → `shouldReconnect` returns false + abort → status `sttGaveUp`. Results reset the budget. Retry only on LONG_PRESS in lens menu "再接続", settings save, or resume. Test: open-without-Results cycles hit give-up.

## 10. Lifecycle & state
- `recordingDesired` (persisted) separate from resource state. Pause sets false. Resume/unlock recreates audio+STT only if true.
- Background/lock: stop audio + STT. Interrupted session can continue within 15 min (same session id).
- End: flush session to Dexie (transcript, cues, mode, timestamps). "保存しない" mode: nothing written.
- Exit: close everything, `audioControl(false)`.

## 11. Phone UI (P0, Ionic, ja, dark mode auto)
Tabs: ホーム / 会話 / 設定.
- ホーム: one Start button + mode line + prep note field; Paused/Interrupted card (再開 / 終了); live session view (status, cues list, transcript, quick-action chips, pause/end, minimize).
- 会話: session list by mode, detail (transcript, cues, plain-text export/copy, delete).
- 設定: AI (provider/base URL, API style, model, key, test), 音声認識 (base URL, model, language, key, test), モード, グラス表示 (cue width, transcript strip, cue hold time), 費用上限, 外観, データ削除, デバッグログ, about. Onboarding: enter keys + test, then first session hint.
Rules: zod-validated inline errors, save disabled until valid, key fields show "保存済み" not the key, toasts for results, no raw stacks.

## 12. Cost (2026-12 public prices)
Deepgram Nova-3 $0.0048/min ≈ $0.29/h. Cue checks ≤ 15/min × ~1.5k tokens: gpt-6-luna ≈ $0.15/h; larger models scale linearly (shown live on phone).

## 13. Acceptance (device, P0)
A1 captions-only shows Japanese captions with speaker marks. A2 question in conversation → answer cue within ~5 s, trigger line shown. A3 statement/small talk → no cue. A4 quick action from actions menu streams result; long result pages with CLICK. A5 switch to OpenRouter base URL + model → next cue uses it. A6 non-whitelisted origin rejected inline. A7 wrong STT key → `sttGaveUp` ≤ 60 s, no further connects. A8 LLM endpoint stalls after headers → timeout status at 30 s. A9 pause → lock → unlock: no audio/STT until resume. A10 session saved and visible on phone; 保存しない mode saves nothing. A11 cost cap reached → cues stop, captions continue.

## 14. Decisions for owner
- D1 Phase plan in PARITY.md (P0 first, then P1…).
- D2 Backend (Cloudflare Worker) for P1+ features that need it (calendar proxy, audience Q&A, voice agent endpoint, cloud backup). Default: decide at P1.

## 15. Open questions
Q1 ja glyph coverage on firmware. Q2 nova-3 ja quality. Q3 CORS of each whitelisted provider from WebView. Q4 whitelist enforcement in QR dev mode; http/LAN origins allowed? Q5 captions during lock. Q6 per-container brightness (dim trigger/transcript). Q7 image container update rate for aperture animation.
