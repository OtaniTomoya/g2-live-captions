# SPEC v2 — g2-live-captions

Status: **v2.9 — v2.9 adds §16 translation priority build (owner request 2026-12-14); v2.7 owner approved 2026-12-14; v2.8 adds §11 implementation decisions (pending owner review); P0 implementation in progress (one PR per module, each Codex-reviewed).**
Audience: agents. Owner does not read code. Implemented: `src/providers.ts`, `src/config.ts` (settings v2), `src/modes.ts`, `src/db.ts`, `src/status.ts`, `src/glasses/*` (layout, text fitting, strings, transcript/cue views, screen reducer, frame composer, input mapping, aperture/icon bitmaps, paced writer, renderer), `src/stt/*` (Deepgram engine, budget, 動作チェック stage 3–4 probes), `src/audio/input.ts`, `src/transcript/store.ts`, `src/llm/client.ts`, `src/cues/` (cue engine), `src/ui/` (phone UI over a fake controller). Remaining `src/` files are pre-v2 stubs rewritten by later PRs.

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
- R8 Keep listening with phone locked/pocketed (I-137, device-verified); survive process loss with checkpoints; user's pause persists across lifecycle.
- R9 Modes (built-in + custom), sessions saved locally (transcript + cues), captions-only mode.
- R10 Polished UI on glasses and phone.
P0 parity scope = rows/sub-rows marked P0 in PARITY.md (85 + 1 'P0 (verify)'; every P0 row names its SPEC section). Mixed IRIS features are split into sub-rows with their own phase. Non-goals for P0: everything P1–P3, any backend.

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
| Phone UI | `@ionic/core` (components build, `ios` mode) + `ionicons` | 9.1.0 (2026-12-11) / 8.1.1 | Web Awesome, Pico (stale), Shoelace (stale), even-toolkit (stale) |
| Phone UI rendering | `preact` (JSX, hooks; no deps) | 11.3.0 (2026-12-05) | lit-html (last release 2026-05, > 6 mo), plain DOM (more own code) |
| UI test DOM | `happy-dom` (vitest per-file env) | 21.0.4 (2026-10-20) | jsdom (many more transitive deps) |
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
- **Start** (idle): current mode name (with category) + hint glyphs. SCROLL cycles modes (incl. "字幕のみ"), CLICK starts, DOUBLE_CLICK exits via `shutDownPageContainer(1)` (OS exit confirm). First session ever: one hint card listing the three ways to get an answer (ask aloud and wait / scroll up → 直前の質問に答える / phone chip), dismissed by CLICK (I-037).
- **Hint glyphs** (I-024): `・` tap, `‥` double-tap, `∧`/`∨` scroll up/down; glyph-advance tested, fallback `^`/`v`; glyph key shown in 設定 > about.
- **Session**: cue area + optional transcript strip + status.
- **Captions-only**: full-height captions (text 1 capture, up to 9 lines at y=0 + status line), no AI, rules §5.5.
- **Actions menu**: native `ListContainerProperty` list (AGENTS rule 10: firmware draws the selection border and moves it per scroll step; ≤ 20 items, item text ≤ 63 UTF-8 bytes, clamped with `…`). The list is the capture container; CLICK reports the selected index (fallback: item name, matched against the displayed sanitized labels; unmatched, ambiguous or out-of-range → no action). Lens menu (LONG_PRESS) uses the same native list.
- **Prep note** (from actions menu, I-042): read-only view of the session prep note, paged like a long cue (CLICK next page, last page CLICK or DOUBLE_CLICK back to live). Empty note → item shows 「準備メモなし」 and is not selectable.
- **History**: past cues of this session, newest first, one cue per view (label, body up to 6 lines, 「trigger」 line) + footer `n/m` and hint glyphs. Own text view, not a native list: list items are single-line ≤ 63 bytes, too short for a cue.
- **Hint card** (first session ever, I-037): shown over the started session on the first Start CLICK (the session starts at once); CLICK dismisses it and marks it seen. Not shown for 字幕のみ.
- **Paused**: paused screen, aperture closed.

### 5.2 Session layout (576×288; columns narrow x=120 w=336 / medium x=60 w=456 / wide x=0 w=576)
| Element | Container | Geometry | Notes |
|---|---|---|---|
| Aperture | image | x=548 y=0 28×28 | own bitmap; states speech (4 frames) / silent / no-input / paused; blank while a cue is shown |
| Cue icon | image | x=548 y=0 24×24 (in the aperture slot) | own bitmaps per cue type + quick action; replaces the aperture while a cue is shown |
| Cue body | text (capture) | y=0, 1–3 lines, cue column (right edge ≤ 544, clear of the 28 px aperture slot) | brightness 4 |
| Trigger line | text | directly below the body, 1 line | page marker `n/m`, dropped count, 「trigger」 (cut with `…`; marker and count never cut); brightness 2 |
| Status | text | y=135, 1 line, column = cue width setting; brightness 3 | `STATUS_TEXT` then mode name; composed by `composeStatus(status, mode, width)`: status text is never cut; mode name gets the remaining width, cut with `…`, omitted if < 2 chars fit; test at narrow/medium/wide with the longest status + a 30-char mode name |
| Transcript strip | text | y=180, 3 lines, caption column (setting: off/3 lines); brightness 2 | whole-word wrap, scrolls by line, new line per sentence, `> ` for self |
Cue width (I-012, "just enough"): one page = the cue area's body lines (4 lines minus the trigger line = 3). Pick the smallest width ≥ the selected cue width at which the wrapped body fits in 1 page (pretext measure); if it fits at none, use wide (576) and page per §5.3. Short cues keep the selected width; width is chosen once per cue and fixed while it is shown. Exact geometry finalized in `src/glasses/layout.ts` with tests (no overlap, fits, line counts, SDK validator). Inner text width = box width − 2×4 px padding (narrow 15 / medium 21 / wide 25 CJK chars on the cue column). Streaming quick-action results are laid out at wide with 3 body lines from the first token (no re-layout per token). Captions-only: captions y=0 9 lines, status y=252, aperture bottom-right (548,258). Other screens: content + status at y=252. Container IDs are fixed per role (`g2lc-<role>`); exactly one capture container per page.

### 5.3 Cue display rules
- New cue does not replace a cue being read: queue (max 3); oldest dropped; the dropped count (`N件省略`) is shown on the next shown cue's trigger line.
- Long cue: head-first pages of the cue area; page marker `n/m`; CLICK = next page, CLICK on last page = dismiss. Cues prompted to ≤ 2 lines (~50 ja chars).
- Cue stays until dismissed or 20 s after last page shown (setting), then next queued cue.
- Quick-action results carry the action's label as the first token `［ラベル］` on the lens and in history (own wording), so requested output is distinguishable from automatic cues.
- Markdown stripped; essentials only; never keys/URLs/raw errors.
- Clear after quiet (setting 字幕を消す: オフ/5秒/10秒/30秒, default オフ; I-063): after that much time with no new partial/final, the transcript strip and captions-only text are blanked (display only; transcript kept in memory/history/saved session); the next partial shows again from a fresh line. Cue area unaffected.
- Dynamic text (captions/cues): characters whose pretext advance is 0 are replaced by `?`; ja/en first. Transliteration of non-supported scripts is P2 (PARITY I-031b).
- All fixed strings centralized; tests: width fits, glyph advance > 0.

### 5.4 Gestures
| Context | CLICK | SCROLL up | SCROLL down | DOUBLE_CLICK | LONG_PRESS |
|---|---|---|---|---|---|
| Start | start mode | prev mode | next mode | exit app | — |
| Session | next page / dismiss cue | actions menu | history | end confirm | if `sttGaveUp`: retry STT; else lens menu |
| Actions menu | run item | prev | next | close | — |
| History | back to live | newer | older | back | — |
| Paused | resume | — | — | end confirm | — |
| Captions | — | — | — | end confirm | if `sttGaveUp`: retry STT; else nothing |
End confirm (I-044, I-045): DOUBLE_CLICK shows 「終了しますか　‥ もう一度で終了　・ 戻る」; a second DOUBLE_CLICK within 5 s ends the session (§10 finalize); CLICK or 5 s timeout returns unchanged. Same flow from actions menu セッション終了 (returns to live, not to the menu). A DOUBLE_CLICK arriving after the 5 s window counts as a new first DOUBLE_CLICK. Menus and history: DOUBLE_CLICK = back to live; scroll inside a native list only moves the firmware selection. Mapping is pure (`src/glasses/screen.ts` reducer + `input.ts`); unknown/IMU/audio events are ignored.
Actions menu items: quick actions (mode-defined, default "直前の質問に答える"), 準備メモ, 要約, 一時停止, セッション終了 (confirm CLICK). Lens menu: cues pause 10 min / quiet cues / cues off / resume / STT reconnect.
Cue presentation states: `on` (generate+show+save), `quiet` (generate+save to session, not shown on lens; phone shows them), `paused` (no generation until timer ends, then `on`), `off` (no generation, no LLM calls). Default per setting (グラス表示 > 控えめ表示).

### 5.5 Captions & transcript (strip and captions-only)
- Width setting 字幕の幅: 狭い / 中 / 全幅, default 全幅 (I-013, I-030); separate from cue width; applies to the transcript strip and captions-only.
- New line per sentence and per speaker change (I-064, I-065); self lines prefixed `> ` (speakerRole self); unknown speaker shown as other. Line data from `TranscriptStore.captionLines()`: a final continues the previous line only if same display speaker, no gap between and that line has no sentence end; the partial continues the last line under the same rule, else starts its own line; a recording gap starts a new line flagged `gapBefore`. Sentence end: one terminator set 。．！？!?…, plus ASCII `.` only before whitespace or text end (`3.5`, `U.S.A` stay whole); a run of terminators and closers 」』）)"' stays with its sentence. With 自分の発言を隠す a hidden self final still ends the line before it (other turns around it never merge). Finals are joined (captions and `lastUtterance()`) with a space only between Latin/digit chars, else nothing. `captionLines(maxLines)` returns the newest complete lines: the window of finals grows backward until it yields > maxLines visible lines or reaches the oldest final, so hidden self speech never displaces visible lines and a sentence merged from many finals is never cut.
- Speaker (no Deepgram diarization): each PCM frame carries the bridge `speakerRole`; the engine keeps a per-connection timeline (audio time → role, wall time) and gives a result the role with most overlap over its audio span; a final whose words fall on different roles is split into one final per role (word start/end times).
- 自分の発言を隠す (default off, I-064): display-only; finals/partials with speakerRole `self` are not drawn in strip/captions-only; `unknown` is shown; transcript, cues and saved session still contain them.
- Scroll by whole lines only; partial text replaces only its own last line (no reflow of earlier lines).
- Dimming (Q6 resolved): `textColor` 0–4 per text container, set at create/rebuild; upgrades omit it (keeps it). Values: cue/captions/main 4, status 3, trigger/strip/footer 2.
- Clear after quiet: §5.3.

### 5.6 Lens write pacing (I-038)
One writer lane per text container; updates coalesced (latest wins), unchanged content skipped, sent at most every 150 ms per container and never concurrently; one shared image lane for all image containers, ≤ 4 updates/s total (250 ms, Q7). Write failures are counted per container across superseding values and reset only by a success; a failed value is retried once unless a newer one is pending; the 2nd consecutive failure is reported as status warn (`STATUS_TEXT.lensWriteFailed`). After 2 create/rebuild failures, each backoff retry uses the latest wanted frame. Rebuild: all lanes paused and drained first (no write in flight), rebuild payload carries ≤ 1000 chars in total (even share, captions keep the tail), the full text follows by upgrade (≤ 2000); images are re-sent after every create/rebuild. Image data: raw Gray8 (w×h bytes, row-major, 0–255) via `updateImageRawData`, encoded in one function (`encodeImage`). A failed create/rebuild is retried at once, then reported and retried with 1 s×n backoff (≤ 5 s).

### 5.7 No-input indication (I-003)
While recording: no PCM frames for 3 s → aperture `no-input` (solid circle) + status `noAudio` (mic source); frames but STT not open → stt status. Questions detected just before a gap stay in the question queue and are retried when input returns.

### 5.8 Status arbitration
Sources mic > stt > settings > llm; error > warn > info; error sticky until recovery. `src/status.ts`.

## 6. Cue engine (P0)
- Triggers (all subject to min interval 4 s, caps, and state `on`/`quiet`):
  - utterance end with ≥ 20 new chars since last check;
  - utterance end that looks like a complete question (ends with ？/? or ja question endings か・の・ですか・ますか・でしょう), any length;
  - flush: 3 s after the last utterance end if any unchecked text remains;
  - silence prompt (mode opt-in, default off): 30 s with no speech while recording and not paused → one prompt; at session start if quiet for 30 s → opener; at most one per silence;
  - recap (mode interval, e.g. 10 min, 0 = off): timer while recording; on pause the timer stops; on resume the next recap covers everything since the previous recap.
  Skip all if every cue type is off.
- Transcript source: `TranscriptStore` (in memory ≤ 1000 finals / 100k chars, oldest dropped; each final emitted once to the lifecycle for Dexie). A final > 2000 chars is never cut: it is stored and emitted as consecutive segments ≤ 2000 chars (break after the last whitespace/sentence end/closer in the chunk's second half, else hard; times proportional), so persistence and context keep all of it; only the display-only partial is cut at 2000. Accessors: `finalsSince(summarizedThrough)` (flags `complete=false` if part was dropped), `charsSince` (unchecked text), `textSince`, `lastUtterance()` (finals between the last two utterance ends, for question detection).
- Input: system prompt (mode) + **clock context** built per request (device local date/time ISO 8601 with UTC offset, weekday, IANA time zone from `Intl.DateTimeFormat().resolvedOptions().timeZone`; time-zone conversions are asked to use IANA names so DST follows the date) + prep note + running summary (≤ 1200 chars) + **unsummarized buffer** (all finals not yet folded into the summary, plus partial). When the buffer exceeds 1500 chars, the oldest 1000 chars are folded into the summary by a summary request before they leave the buffer; buffer hard cap 3000 chars (if summary requests fail, oldest text is dropped with status warn). Nothing leaves the context without being summarized first.
- Output: JSON `{cue: null | {type, text, trigger}}` validated with zod. Use `response_format` json_schema when endpoint supports it (setting), else json_object/prompt; invalid → content never shown; status `llmError` (warn, short) immediately on the first failure, cleared by the next valid response; 3 in a row → error severity. Recovery is automatic: the next trigger (or flush 3 s later) sends a new request; no gesture retries a failed cue. A failed quick action shows `llmError` and is rerun from the actions menu. `STATUS_TEXT.llmError` says exactly this (`▲ AI 失敗 次の発言で再試行`).
- Question queue: questions detected while a request is in flight are kept (max 3).
- Cadence (I-069): at most one cue request in flight; triggers arriving during it are coalesced into one follow-up check after it ends (queued questions first); in fast conversation this paces checks to ≥ 4 s apart.
- Silence rule (I-067): prompt requires `cue: null` unless an enabled cue type applies; plain statements and small talk get no cue, but a high-confidence false factual claim gets a fact-check cue (I-071) and debate mode flags fallacies/claims (I-086) even without a question. Questions are answered only after the utterance ends.
- Cue types and labels (`src/modes.ts`): answer 回答, followUp 質問案, explain 補足, factCheck 訂正, share 話題, advice 助言, recap まとめ, fallacy 論点 (debate). History labels: every cue in history carries its type label as `［ラベル］`, quick actions their action label (I-008).
- Answer that (I-082): answers from transcript + model knowledge; web search joins when I-072 (P1) lands.
- Fact-check only high-confidence false claims; no opinions.
- Quick actions: one request, streamed into cue area, same paging.
- Language: transcript in source language, cues in output language setting (default ja).
- Caps: per-session max LLM calls (default 300) and max output tokens per call (cue 120, action 400); daily cap (default 1500 calls, local day, Dexie `usage`); on cap → status warn, cues stop, captions continue.
- LLM deadline: `AbortSignal.any([user, AbortSignal.timeout(30 s)])` passed to SDK and kept through stream consumption; cleaned up on finish. No auto retry.
- Implementation decisions (`src/cues/`, `src/llm/client.ts`):
  - Engine input: `onPartial`, `onFinal({text, speaker, at})`, `onUtteranceEnd`, `setRecording`/`pause`/`resume`, `setCueState`; output: events (`cue`, `action` stream updates shaped as the lens `LensCue`, `status` for source `llm`, `context` for checkpoints, `usage`, `llmError` detail) + `appendCue` rows (none when the session is not persisted).
  - Deadline timer is a cleared `setTimeout` feeding the `AbortSignal.any` (same semantics, testable). Each body/stream read is raced against the signal; any early stream exit (abort, error event, throw) aborts the stream controller and closes the iterator.
  - Request params: chat `max_completion_tokens` on api.openai.com, `max_tokens` elsewhere; responses `max_output_tokens`, `store:false`. json_schema via the SDK's `zodResponseFormat`/`zodTextFormat` (wire schema: enum of enabled types, plain strings). Keyless custom records send no Authorization header.
  - Failure handling: a failed check is never re-sent by itself. A failed question is re-queued (≤ 2 attempts) and retried at the next utterance end; a follow-up runs only for triggers that arrived during the failed request. Missing key / invalid record / 401 / 403 block automatic checks (status `keyNeeded`/`settingsMissing`, error) until settings are saved or a request succeeds; quick actions still try. Blocks and unblocks are tied to the settings revision at send time: results of requests sent before the last save are ignored for blocking.
  - Validation: type ∈ enabled types, text 1–400 chars (lens pages longer text), trigger cut to 200; empty trigger on a question falls back to the question. Any LLM failure counts toward "3 in a row"; a valid cue or a successful quick action resets it.
  - Cue states: utterances heard while `off`/`paused` are not queued; entering `off`/`paused` aborts the check in flight and clears queued triggers; a check started before that (or in an ended session) never re-queues its question/chars. Summary folds continue in `paused` (context only); `off` makes no calls at all (buffer then drops at the hard cap without warn). Quick actions and 要約 run in every cue state (explicit request) and obey caps.
  - Silence prompt: opener if no final yet, else silence prompt; one per silence. Recap: skipped (not queued) while cues are off/paused or when nothing was said since the last recap; on resume the timer restarts with a full interval. Recap prompt marks the last recap position in the transcript. "Said since last recap" = final seq > recap seq (folded finals count); a recap advances the marker only to the last final included in its request. After a recap, a fold never crosses the marker: speech after it folds into a separate since-recap summary, shown right after the marker in prompts and merged into the earlier summary once a recap covers it (by seq; on doubt it is repeated, never skipped). Checkpoints store both parts in `summary`, split by the marker line.
  - Summary folds: internal summary written in English (names/terms in original script), max 600 output tokens; repeated until the buffer is ≤ 1500; after a failure no fold for 30 s. Hard-cap loss shows `llmContextLost` (warn) until the next successful fold.
  - LLM status priority (one source): block (error) > 3 failures (error) > cap `llmCap` (warn) > failure `llmError` (warn) > `llmContextLost` (warn) > streaming `llmAnswering` (info).
  - Usage: every attempted request (cue, fold, action) counts one call (session + Dexie daily); a reservation still pending when its session ends is dropped and never counts toward or caps the next session; `costUsd` stays 0 in P0 (no pricing data). Prompt context also lists the last 3 cue texts to avoid repeats. 要約 is saved as CueRow kind `summary`, label 要約.

## 7. Modes (P0)
Mode name max 16 chars (lens shows it cut per §5.2). Built-in (own wording): 会話 (meetings: answers, gentle corrections, follow-ups), 傾聴 (one person: few cues), 講義 (define terms, names, recaps, never prompt to speak), 討論 (fallacies, fact-checks), 字幕のみ (no AI; **never persisted** regardless of settings: no session row, no checkpoints, transcript only in memory). Custom: name, category (groups the mode list on Home and Start, I-092), purpose line, cue types on/off, silence prompt on/off (default off), recap interval, prep note, quick actions (label + prompt), output language, "保存しない". Reorder by drag. Sessions tagged by mode. "保存しない": cues as usual, nothing saved (explicit memories/to-dos are P1 features and follow I-095 then).

## 8. Providers, keys, whitelist
- Whitelist (packaged): Deepgram (https/wss), OpenAI, OpenRouter, Groq, DeepSeek, Together, Fireworks, x.ai, Google Gemini OpenAI-compat (generativelanguage.googleapis.com), Anthropic OpenAI-compat. Each verified for CORS before release; failing ones removed.
- Base URL UI: provider picker (whitelisted origin + default path) or "その他": origin must be in whitelist; otherwise inline error "この接続先はアプリに登録されていません（追加にはアプリの再ビルドが必要）". Adding an origin = edit `app.json` + `evenhub pack` + reinstall Private build (documented in README).
- Custom (その他) records may leave the key empty (no Authorization header) for keyless endpoints on whitelisted HTTPS origins. HTTP/LAN local servers are P2 (PARITY I-123b, needs Q4).
- Credentials are stored per provider record `{id, origin, baseUrl, model, apiStyle, key}` (separate stores for LLM and STT); settings hold only `activeLlmId`/`activeSttId`. Switching provider changes the active id only, so keys of other providers stay saved (I-122). Each record's key is bound to its origin: `canonicalBaseUrl`, `keyOrigin`, `credentialFor`, `applyEndpointEdit` apply within one record (https/wss only, no userinfo/query/fragment; editing a record's base URL to another origin without a new key drops that record's key). Delete record = delete its key. Records: LLM `{id, presetId, label, endpoint{baseUrl, apiKey, keyOrigin}, apiStyle, model, structuredOutput json_schema|json_object|prompt}`, STT `{id, presetId, label, endpoint, model, languageMode ja|pinned|multi, pinnedLanguage}`. Settings JSON (zod, field-level fallback, corrupt records dropped) under `g2lc.settings.v2` in bridge local storage; sessions/modes/usage in Dexie. `app.json` whitelist == `WHITELIST` in `src/providers.ts` (test-enforced).
- Test connection buttons (per field): LLM = 1 request max 1 token; STT = open + CloseStream + close (SDK, `reconnectAttempts: 0`, 12 s cap). These prove reachability only. STT result: ok / auth / network / timeout / config (no usable key). Browsers hide the WS handshake status, so an opaque rejection while `navigator.onLine` is treated as auth (message names キー and 接続先); offline → network. A close before open decides only after one event-loop turn, so the SDK's error that follows its synthetic close classifies the failure (TIMEOUT → timeout, 401/403 → auth, 5xx → network).
- STT key↔host: key only from `credentialFor(record.endpoint)`; the SDK `baseUrl` is that same canonical base URL with a trailing `/v1` removed (SDK appends `/v1/listen`), refused unless its origin equals the key's origin and is whitelisted. The SDK sends the key in the browser via `Sec-WebSocket-Protocol: token,<key>` (never in the URL).
- 動作チェック (設定 top + after onboarding; I-116): end-to-end, stops at the first failing stage and names cause + fix in ja: (1) settings complete/valid; (2) glasses connected (bridge + display write ok); (3) mic: selected source delivers PCM frames within 3 s and reaches speech level while the user says the shown phrase (fail → マイク/接続先の案内); (4) STT: those frames give a final result containing speech within 10 s (stream open but no Results → 音声が届いていない or 言語/モデル設定; auth/close codes → キー/接続先); (5) LLM: one cue request with the recognized text returns schema-valid JSON within 30 s (auth/404/model/CORS/timeout each mapped to a fix). Uses the real session pipeline, not separate code paths; cost ≤ 1 small request. Test with mocks: WS opens but no audio frames → stage 3 fails; frames but no Results → stage 4. Stage 3 pass = frames within 3 s and any frame (from the first) with RMS ≥ 0.015 FS. No baseline calibration: the phrase is shown when the check starts, so a user who speaks at once would set a speaking baseline; a muted/dead mic stays below the floor, and stage 4 verifies actual speech. Stage 4 causes: never opened → キー/接続先; opened but no Results in 10 s → 音声が届いていない; Results but no speech final → 言語/モデル.

## 9. STT recovery
- SDK `reconnectAttempts: 5` is not enough (SDK resets its counter after 5 s uptime regardless of Results). App budget: a "failed cycle" = connection that closes or errors without any Results since it opened. A connection that stays open is healthy regardless of Results (silence is normal; audio frames keep it alive). Recovery starts at the first failed cycle; give up after 5 consecutive failed cycles or 60 s of recovery without a Results-producing connection → `shouldReconnect` returns false + abort → status `sttGaveUp`. Results reset the budget. Tests: open-without-Results close cycles hit give-up; an open stream with 90 s of silence then speech never gives up. Retry only on LONG_PRESS (sttGaveUp) or lens menu "再接続", settings save, or resume (`SttEngine.restart()`: fresh connection, full budget).
- Settled details (`src/stt/budget.ts`, `src/stt/deepgram.ts`): any Results message counts (also empty transcripts). Time spent open is excluded from the 60 s clock (open = healthy). Recovery also starts when a connection that had Results drops (failure count stays 0), so a stalled reconnect still ends in give-up. The SDK error path (handshake failure/timeout) does not consult `shouldReconnect` and emits close+error for one failure: counted once; give-up therefore always aborts the connection's `AbortSignal`. SDK `reconnectAttempts: Infinity`: the app budget is the only cap (give-up aborts the SDK socket). The SDK counter resets only after 5 s uptime, so any finite cap runs out on a link whose streams each give Results but drop within 5 s, ending in gaveUp although they worked (test: 80 such cycles, real SDK reconnect logic, never gaveUp). Connect timeout 10 s. Uplink backpressure: before each send while open, if the SDK socket's `bufferedAmount` exceeds 5 s of audio (160 000 bytes, same budget as the connecting queue), the frame is dropped (counted) and the connection is recycled via the SDK `reconnect()`: one cycle end for the budget, status `reconnecting`, frames queue until the next open. KeepAlive (SDK `sendKeepAlive`) after 4 s without audio sent while open, so mic gaps do not idle-close the stream. A drop clears the shown partial.

## 10. Lifecycle & state
- `recordingDesired` (persisted) separate from resource state. Pause sets false. Resume/unlock recreates audio+STT only if true.
- Background/lock: do **not** stop audio/STT (I-137). Listening continues as long as Even Hub keeps the WebView alive. If the platform suspends it, on return: detect gap, mark it in the transcript, recreate audio+STT if `recordingDesired`. Device test A12 decides; if Even Hub cannot capture while locked, PARITY I-137a is revised to a documented limitation.
- Checkpoints: live session row in Dexie created at start; each final segment and each cue appended (debounced ≤ 2 s); state (mode, cue state, summary, recordingDesired) saved on change. After process loss, app start finds an unfinished session < 15 min old → glasses/phone offer 再開 (same session id) or 終了 (finalize). Older → finalized automatically.
- End: finalize the row. Finalization (set `endedAt`, run once, idempotent by session id) is triggered by: End (phone/actions menu/paused DOUBLE_CLICK), app exit by DOUBLE_CLICK on Start (`shutDownPageContainer`), and `SYSTEM_EXIT_EVENT` (glasses display closed; I-140). `ABNORMAL_EXIT_EVENT` and process loss do NOT finalize: the row stays unfinished for the restore offer. Sessions with no finals and no cues are deleted instead of saved. "保存しない" modes and 字幕のみ: no row, no checkpoints (process loss = data gone, by design).
- Exit: close everything, `audioControl(false)`.
- Mic open (I-135): warm-up; on failure (`audioControl` false or throws) retry twice (1 s apart) then `micError`. Mic close: `off` only after `audioControl(false)` returns true; false/throw → retry twice (1 s apart) → state `closeError` (status `micCloseError`, error), mic treated as possibly open so a later stop/start closes again. start/source switch closes the current mic first; if that close fails → `closeError`, the new source is not opened. `audioControl` calls are serialized so a stale open cannot land after a close. Bridge PCM: Uint8Array or number[] s16le; an odd trailing byte is carried to the next frame. While STT is not open, frames wait in a queue capped at 5 s of audio (oldest dropped, counted) and are flushed on open; dropped while gaveUp.
- Pause (I-138): persists across app close; Home shows Paused card (再開 / 終了); one continuous transcript per session.

Mic source: setting default グラス. Phone-started sessions use the setting; glasses-started sessions always use the glasses mic (I-135). Switching mid-session restarts audio only (STT stream kept).

## 11. Phone UI (P0, Ionic, ja, dark mode auto)
Tabs: ホーム / 会話 / 設定.
- ホーム: one Start button + mode line + prep note field + mic source toggle (グラス/スマホ); Paused/Interrupted card (再開 / 終了); live session view (status, cues list, transcript, quick-action chips, pause/end, minimize).
- 会話: session list by mode, detail (transcript, cues, plain-text export/copy, delete).
- 設定: 動作チェック, AI (provider list: add/select/edit/delete records; base URL, API style, model, key, test), 音声認識 (base URL, model, language, key, test, **マイク: グラス / スマホ**), モード, グラス表示 (cue width, transcript strip, cue hold time; 字幕: 字幕の幅, 字幕を消す, 自分の発言を隠す — I-060), 費用上限, 外観, データ削除, デバッグログ, about. Onboarding: enter keys + test, then first session hint.
- Start (I-099, I-134a): Home Start opens a small sheet (mode, prep note, mic source, 開始). Glasses CLICK on Start starts with the current mode and saved prep note.
- Home also shows: 字幕のみ shortcut (I-098c); one-line 更新のお知らせ after a version change, dismissible (I-098a).
- Live session view (I-056a, I-100a): lens-look status line (same text as glasses), tabs キュー / 文字起こし, quick-action chips, pause, end, cue state control (オン / 控えめ / 10分停止 / オフ), minimize (back to Home with a live banner), no-audio warning (§5.7) and mic failure alert with fix.
- Session detail: transcript as one line per speaker turn, paragraphs for long turns (I-152); cues with labels; per-session cost (I-147).
- 設定 > AI / 音声認識 list each provider record as one row with chip 接続済み / 未設定 / キーが必要 (I-111); tap = details.
- 音声認識 language (I-126a): 日本語 (default) / pinned other language / 自動（多言語, Deepgram `multi`）for two languages in one session.
- Deepgram listen.v1 options: model (record, default nova-3), language `ja` | pinned code | `multi`, encoding linear16, sample_rate 16000, channels 1, interim_results, punctuate, smart_format, endpointing 300 ms, utterance_end_ms 1000. Utterance end = `speech_final` or `UtteranceEnd`, emitted once per utterance. `UtteranceEnd` is ignored when `last_word_end` is -1 (Deepgram: already finalized) or ≤ the stream-time end (Result start+duration) of the finals already closed on this connection (stale notice for a closed utterance), so it never ends a later utterance early. Spaces between Japanese tokens in transcripts are removed.
- 外観: ライト / ダーク / 自動 (I-112).
- データ削除: deletes sessions, modes, settings and keys after confirm (I-146).
- Onboarding (I-114, own-keys path only): short intro, enter keys, 動作チェック, three ways to ask.
Rules: zod-validated inline errors, save disabled until valid, key fields show "保存済み" not the key, toasts for results, no raw stacks.
Decisions (implementation, v2.8):
- Boundary: UI talks only to `AppController` (`src/ui/controller.ts`: observable live session / self-check / log + actions) and `AppStore` (config/db). `FakeController` backs tests and `npm run dev`; the lifecycle PR provides the real one.
- Shell: Ionic `ios` mode on every platform; one `ion-nav` per tab (push, back, swipe-back); alerts/sheets/toasts via Ionic controllers. Ionic host classes are never written through `class` (error state toggled with classList).
- Home: lens panel (current mode; tap → Start sheet) + 開始; rows 準備メモ (preview → sheet), マイク toggle (writes `settings.mic`; mid-session also `setMic`, failure → toast; same in 設定 > 音声認識 and the no-audio card), 字幕のみで開始 (starts at once). Start sheet: modes grouped by category, 字幕のみ last; prep note is saved into the mode's `prepNote` (so glasses Start uses it); mic saved to `settings.mic`; starting saves `activeModeId` (not for 字幕のみ); 開始 disabled with the first validation issue + 設定を開く.
- Paused/Interrupted card when the live phase is `paused`/`interrupted`; live banner + tab badge when a running session is minimized. Live view closes itself when the session ends elsewhere. Mic failure alert once per failure (再試行 / switch mic); no-audio card offers スマホのマイク.
- Provider forms: an error shows once its field is edited, blurred or non-empty; 保存 needs valid + changed; 接続テスト needs valid; a preset draft becomes a record only on 保存; the first saved record becomes active if none is; key placeholder 保存済み/未設定; base-URL origin change shows a re-enter-key hint.
- Modes: built-ins read-only except 準備メモ and 保存しない (複製 to customise); custom modes deletable; drag order is the order on Home, Start sheet and glasses (字幕のみ always last).
- グラス表示 saves on change; adds `display.quietCues` (控えめ表示で始める) = default cue state `quiet` (§5.4). 費用上限 uses SettingsSchema bounds and shows today's usage. データ削除 is refused while a session exists, then pops every tab to its root (no cached detail) and reopens onboarding.
- 更新のお知らせ: shown when onboarded and `lastSeenVersion` ≠ app.json version; dismiss or finishing onboarding stores the version.
- Onboarding: modal; every step skippable (AI/音声認識 steps show an unsaved preset draft when no record exists); 閉じる or finishing sets `onboarded`. Export: clipboard, plus `navigator.share` when present.

## 12. Cost (2026-12 public prices)
Deepgram Nova-3 $0.0048/min ≈ $0.29/h. Cue checks ≤ 15/min × ~1.5k tokens: gpt-6-luna ≈ $0.15/h; larger models scale linearly (shown live on phone).

## 13. Acceptance (device, P0)
A1 captions-only shows Japanese captions with speaker marks. A2 question in conversation → answer cue within ~5 s, trigger line shown. A3 statement/small talk → no cue. A4 quick action from actions menu streams result; long result pages with CLICK. A5 switch to OpenRouter base URL + model → next cue uses it. A6 non-whitelisted origin rejected inline. A7 wrong STT key → `sttGaveUp` ≤ 60 s, no further connects. A8 LLM endpoint stalls after headers → timeout status at 30 s. A9 pause → lock → unlock: no audio/STT until resume. A10 session saved and visible on phone; 保存しない mode saves nothing. A11 cost cap reached → cues stop, captions continue. A12 phone locked + pocketed 2 min while talking → transcript continuous (or limitation recorded). A13 字幕のみ end → no stored session. A14 short question 「何時ですか？」 then silence → answer cue. A15 silence prompt on, 30 s quiet → one prompt; recap interval fires and covers since last recap after pause/resume. A16 quiet cues → nothing on lens, cues visible on phone and in saved session. A17 kill app mid-session, restart within 15 min → resume same session with transcript+cues. A18 mic set to スマホ → captions come from phone mic; glasses-started session uses glasses mic. A19 captions-only with bad STT key → sttGaveUp → LONG_PRESS retries. A20 malformed cue JSON → status warn on first failure, nothing shown. A21 quick action result shows its label on lens and in history. A22 question at minute 3 about a fact said at 0:30 → answer uses it. A23 OpenAI → OpenRouter → OpenAI switch → OpenAI works without re-entering its key. A24 close the glasses app display mid-session → session finalized once; next launch offers no resume. A25 custom mode with a 16-char name + longest status → status fully readable at all widths. A26 動作チェック with mic muted → fails at mic stage with fix text; with wrong STT language → fails at STT stage. A27 字幕を消す=5秒 → captions blank 5 s after speech stops, reappear on next speech. A28 90 s silence then speech → captions resume without sttGaveUp. A29 malformed cue JSON then next utterance → new request, valid cue clears the warn. A30 「今何時？」 → cue gives the device's current local time. A32 字幕の幅=狭い → strip and captions-only use the narrow column, cue width unchanged. A33 自分の発言を隠す on → own words not on lens but in saved transcript. A34 actions menu → 準備メモ shows the note paged, back to live. A35 cut glasses audio 3 s → aperture solid + 音声なし status. A36 someone states 「富士山は日本で2番目に高い山」 (no question) → fact-check cue with the claim on the trigger line; small talk still silent. A37 Session DOUBLE_CLICK twice → session ends and is saved; DOUBLE_CLICK then CLICK → back to live. A38 cue width 狭い: a 2-line cue stays 336; a cue needing 5 lines at 336 but 3 at 456 shows at 456 on 1 page; a cue needing >3 lines at 576 shows at 576 paged `1/2`. A31 「ニューヨークは今何時？」 asked in summer and in winter → offset differs by DST (−13 h vs −14 h from JST).

## 13a. P1 preview — Calendar (owner decision 2026-12-14, I-169)
Detailed P1 spec comes before P1 work; these constraints are fixed now.
- Source: Google Calendar only (owner's choice). IRIS's .ics/CalDAV/Outlook paths are not planned (PARITY I-169a/b).
- Scope: **`https://www.googleapis.com/auth/calendar.events.owned.readonly` only** (read-only, events on calendars the user owns). No `calendar.readonly`, `calendar.events.readonly`, `calendarlist`, `freebusy` or write scopes.
- Calendar selection: requests use `calendarId=primary` only; never list calendars, never read colleagues', shared, resource or subscribed calendars, also for Google Workspace (organization) accounts. Events where the user is only an attendee appear because they are on the primary calendar; nothing else.
- Read fields: summary, start/end, location, attendees count, description (trimmed); stored only for the day on the phone; never sent anywhere except the user's own LLM endpoint when a cue/brief needs it.
- Auth: Google blocks OAuth inside embedded WebViews and the device flow does not allow Calendar scopes, so sign-in runs in the phone's system browser via a minimal backend (decision D2): authorization code + PKCE, pairing code shown in the app, tokens returned to the app only; backend stores no calendar data. Disconnect = revoke token + delete local data.
- Workspace accounts: admin may block unverified third-party apps; the app shows the Google error in plain ja and does nothing else. OAuth client in Testing mode issues 7-day refresh tokens → weekly re-sign-in unless the app is verified/internal (Q8).
- Whitelist: `https://www.googleapis.com`, `https://oauth2.googleapis.com`, backend origin.
- Review: AGENTS rule 13 enforces scope + calendarId limits.

## 14. Decisions for owner
- D1 Phase plan in PARITY.md (P0 first, then P1…).
- D2 Backend (Cloudflare Worker) for P1+ features that need it (calendar proxy, audience Q&A, voice agent endpoint, cloud backup). Default: decide at P1.

## 15. Open questions
Q1 ja glyph coverage on firmware. Q2 nova-3 ja quality. Q3 CORS of each whitelisted provider from WebView. Q4 whitelist enforcement in QR dev mode; http/LAN origins allowed? Q5 captions during lock. Q6 resolved: per-container brightness via `textColor` 0–4 (§5.5); device-verify the visual steps. Q7 image container update rate for aperture animation. Q9 OS contextual menu (`menuObject`, `menuItemClick` events): how the user opens it on device is unknown; the app does not depend on it (events mapped but unused). Q10 device-verify: image pixel format (raw Gray8 chosen per simulator 0.9.2 changelog; packed Gray4 is the alternative), native list behaviour (selection index on CLICK, DOUBLE_CLICK delivery on a list, 63-byte item limit), scroll events from a capture text container whose text does not overflow, exact inner width with `paddingLength` 4, whether the 1000-char limit is per page or per container (we assume per page), aperture readability at 28×28. Q8 Google OAuth client mode for calendar (Testing = 7-day refresh tokens vs verification/internal app). Q11 Reasoning models: the 120-token cue cap can be spent on reasoning tokens (empty output); per-record reasoning effort or a larger cap may be needed (owner). Q12 The `openai` SDK adds `x-stainless-*` request headers; check they pass each provider's CORS preflight (part of Q3). Q13 json_schema acceptance per provider (Gemini/xAI/OpenRouter models); otherwise set the record to json_object.
Q14 Even app WebView: do `navigator.clipboard` / `navigator.share` work (session export)? Q15 Phone UI uses Ionic `ios` styling on Android too — OK? Q16 Start-sheet prep note is stored on the mode (shared with glasses Start) rather than per session — OK? Q17 Built-in modes editable only for 準備メモ / 保存しない (others via 複製) — OK?

## 16. Translation mode (priority build, owner request 2026-12-14)
Owner: "build only this first, usable now" for an academic conference (12/14–17). Pulls PARITY I-033 (P1) forward as a separate build flavour; P0 modules unchanged except where noted. Branch `translate` (base `integration`).
### 16.1 Behaviour
- Speech in any non-Japanese language → Japanese translation on the lens. Japanese speech (usually the owner) → the Japanese text + its English translation (owner reads the English aloud).
- STT: Deepgram `model=<record model, default nova-3>`, `language=multi` forced for this mode whatever the record's language setting, `language_hint=ja&language_hint=en` (only for nova-3 models; hints bias, never restrict). Verified 2026-12-14 on developers.deepgram.com (Multilingual Codeswitching, Nova-3 language prompting, changelog 2026-10-23): nova-3 multi = 55 languages incl. `ja`, streaming, per-word `words[].language` + `alternatives[].languages` (by word count). Other params as §8/`connectArgs` (endpointing 300 kept: Deepgram suggests 100 for code-switching, but 100 fragments Japanese sentences; units are built from finals, not endpoints).
- STT events carry `language` (BCP-47 base, lower case) when Deepgram gives it: per split part = language with most chars among its words, else `alternatives[].languages[0]`.
- Units (`src/translate/units.ts`, pure): finals are appended to one pending unit (joined like `TranscriptStore`). Flush when: (a) text ends with a sentence terminator (§5.5 set); (b) utterance end and weight ≥ 8 (weight: CJK char 1, other char 0.5); (c) weight ≥ cap (ja 50, other 90) — cut at the last 、，,;: or space after 60 % of the cap, rest stays pending; (d) a final whose language differs (ja vs other) from the pending unit → flush pending first; (e) 1.5 s without a new final while pending (also after a short utterance end); (f) stop → pending text is discarded (no request after the user asked to stop). Partials never enter units.
- Language of a unit: chars-weighted vote of its finals' `language` (ja vs other); no language info → script heuristic: any kana → ja; Han without kana → ja (owner context; Chinese is labelled by Deepgram); otherwise other. Direction: ja → en; other → ja.
- Translation (`src/translate/engine.ts`): one streamed LLM request per unit via the existing transport (active LLM record, key bound to its origin, 30 s deadline, no retries). Prompt (`src/translate/prompt.ts`): interpreter at an academic conference; faithful, natural, concise; keep names, numbers, technical terms, acronyms; fix obvious recognition errors from context; fragment → translate the fragment; output only the translation (no quotes/notes/romanization). User message = up to 3 previous units' sources (context, not to translate) + the unit. Max output tokens = `caps.actionMaxTokens`. No temperature param (reasoning models reject it). At most 2 requests in flight; queued units of the same direction are merged (sources joined, ≤ 2× cap) when a slot frees. Overload: at most 6 units wait (`MAX_QUEUED`); a new unit past that skips the oldest waiting ones (pair cancelled, note `追いつかないため省略` on the phone, hidden on the lens) and shows `llmBehind` (`▲ 翻訳が追いつかず一部省略`, warn; not over a cap/failure status), which a success clears only ≥ 10 s after the last skip; so memory and lag stay bounded (≤ 200 pairs, ≤ 8 unfinished). Daily cap = `caps.dailyCalls` counted in Dexie `usage` (shared with cues); reached → status `llmCapTranslate` (`▲ AI 上限到達 翻訳停止`), STT continues, phone shows it; while capped, the success or failure of a request already in flight keeps that status. Failure → pair marked failed (`翻訳できませんでした`), status `llmError` warn (cleared by the next success); 3 in a row → error severity. Settings saved mid-run: the next request uses them; STT record change restarts STT; active STT record deleted or left unusable (validateSttRecord fails) → run stopped (STT closed, mic off) + `settingsMissing`.
- Pairs kept in memory only (max 200, oldest dropped); never persisted (no session row, no checkpoints); cleared on next start.
- Glasses-started runs use the glasses mic; phone-started use `settings.mic` (§10). Background/lock: nothing is stopped (§10); on foreground enter / visible, while running, a mic that is off/error/closeError/noAudio is reopened, and one that reads `on` is reopened when no frame arrives within 1.5 s (native capture can die without a close event). Start/stop races: a start superseded by stop (+ new start) only cleans up its own STT engine; it never closes the shared mic (the superseding stop/start already aborted its open).
### 16.2 Lens (576×288, wide column, no aperture/icons)
| Role | Box | Bright | Content |
|---|---|---|---|
| trHistory (capture) | y=0, 2 lines | 3 | translations older than the shown pair, oldest first, wrapped, last 2 lines |
| trSource | y=62, 1 line | 2 | source of the shown pair, head, cut with `…` |
| trText | y=97, 4 lines | 4 | translation of the shown pair (streams); last 4 lines if longer; `…` while waiting; failure text |
| trPartial | y=213, 1 line | 2 | sources of newer, not yet translated units + live partial; tail, leading `…` when cut |
| status | y=252, 1 line | 3 | `composeStatus(status, '翻訳')` |
Shown pair = newest pair with translation text or failed; if none, the newest pair (`…`). Dynamic text through `sanitizeGlyphs`/markdown strip; every line fitted with pretext (§5.3). Fixed geometry: no rebuild while running; writes paced by `WriteLane` (§5.6).
Start screen (main 4 lines at y=81 + bottom status): `翻訳` / `外国語→日本語　日本語→英語` / `・ 開始　‥ 終了` / `翻訳中　‥ 停止　長押し 再接続`.
Gestures: Start: CLICK start (glasses mic), DOUBLE_CLICK exit (`shutDownPageContainer(1)`). Running: DOUBLE_CLICK stop → Start, LONG_PRESS STT restart (also leaves `sttGaveUp`), CLICK nothing. `systemExit`/`abnormalExit`: stop + mic off.
### 16.3 Phone (this build)
Tabs 翻訳 / 設定 only (会話 tab, modes, 動作チェック, onboarding, sessions hidden: not working in this build).
- 翻訳: lens-look panel (status line, mic chip), big 翻訳を開始 / 停止 button, mic segment グラス/スマホ (mid-run switch restarts audio only), setup card when settings are incomplete (opens AI / 音声認識), running pairs newest first (source dim, translation bold; ja→en and other→ja labelled `日→英` / `→日`), live partial, today's calls vs daily cap.
- 設定: AI and 音声認識 provider screens (existing; test buttons real: LLM = one request ≤ 16 tokens, empty text counts as reachable; STT = open + close stream), hint that translation always uses 自動（多言語）, 費用上限, 外観, このアプリについて.
- Startup waits ≤ 6 s for the Even bridge; settings then live in the bridge's local storage. Without it (browser `npm run dev`): UI works with localStorage settings, a warning card shows and start is disabled (controller refuses with `グラスと接続できません（Evenアプリから開いてください）`); a bridge that arrives later reloads the page.
### 16.4 Errors
Mic/STT/LLM/settings statuses via §5.8 arbitration on lens and phone. Start refused (toast on phone, status on lens) when settings invalid (`validateSettings(s, true)` → `settingsMissing`).
### 16.5 Acceptance (T = mocks in CI, D = device)
T1 English finals "Hello everyone. Today" → unit "Hello everyone." translated to ja, request has English→Japanese direction, lens trText shows streamed ja, trSource the English. T2 Japanese final → en request; lens shows ja source + en text. T3 unit ≥ cap without terminator is cut at a boundary. T4 language switch mid-utterance flushes. T5 3 units queued behind 2 in flight → merged into one request. T6 LLM error → failed pair + llmError; next success clears. T7 daily cap → no request, llmCap. T8 lens text containers ≤ 8, one capture, all lines fit pretext, payload ≤ 1000 chars. T9 stop closes mic and STT; DOUBLE_CLICK on Start exits. T10 key only sent to the record origin (transport reuse). T11 phone start/stop, pairs shown, settings test buttons call real tests (mocked network).
D1 English talk → ja on lens ≤ ~3 s after sentence end. D2 owner speaks ja → en on lens. D3 mixed-language Q&A switches direction. D4 phone locked 2 min while translating keeps working (or limitation noted). D5 wrong LLM key → `▲ AI 失敗` visible, captions-like partial continues. D6 brightness steps (2/3/4) distinguishable (Q6).
