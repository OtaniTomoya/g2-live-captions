# CLAUDE.md

Implementation rules for agents changing this repo. Review rules: AGENTS.md (Codex reviews every PR
against them).

Personal Even G2 (Even Hub) app reproducing IRIS's behaviour (live captions, AI cues, modes, sessions,
translation, live minutes) with user-chosen STT/LLM providers. Owner does not read code; docs are for
agents.

## Sources of truth
- `docs/SPEC.md`: requirements, stack, design decisions. `docs/PARITY.md`: IRIS behaviour map.
- `docs/DEVICE_TEST*.md`: manual device acceptance steps. `README.md`: owner-facing, Japanese.
- **Where things stand**: the SPEC status line and the PARITY status line. Update both in the PR that
  changes it (phase started/shipped, release to `main`, device acceptance done).
- **Docs vs code**: when a doc and existing code disagree, follow the existing code's way. Collect every
  discrepancy you find and list all of them in your final reply (file, what the doc says, what the code
  does). Fix the doc in the same PR when the code is right.

## Rules
- **Public repo.** Never commit API keys, tokens, personal emails/phones, real transcripts or recordings.
  Keys are entered at runtime in the phone UI and stored with `bridge.setLocalStorage` only. Never log a
  key, a full request header, or a URL carrying a key. Tests use mocks, never real keys.
- **Spec first.** No feature code before its requirements/spec/stack are in `docs/SPEC.md` and approved
  by the owner. Change the spec in the same PR as any behaviour change.
- **Maintained OSS first, minimal own code.** Before writing code, check whether the SDK, an existing dep,
  or an official/widely used, actively maintained library covers it; use it. Own code only for app-
  specific logic (SPEC §3 lists it). New deps: release within 6 months, few transitive deps, browser
  support, exact version pin. Dependabot keeps them current.
- **Display limits**: 576x288 px, <= 8 text containers, exactly one with `isEventCapture: 1`, <= 1000
  chars on create/rebuild, <= 2000 on `textContainerUpgrade`. Retry failed `createStartUpPageContainer`
  calls until one succeeds per launch, then use `rebuildPageContainer`.
- **Lifecycle**: assume the WebView, WebSocket and audio capture can die on background/lock; every
  long-lived resource needs a recovery path and cleanup.
- **Audio**: mic PCM is 16 kHz s16le mono.
- **Tests**: every fix gets a test that fails without it. `npm run check` must pass before push (CI runs
  it; a Biome error fails CI).
- **Readability is not a goal**: optimize for correctness, testability, agent maintainability. Docs in
  concise, token-efficient English.
- **UI must be polished** on glasses and phone (SPEC §5, §11). User-facing text is Japanese.
- Do not copy IRIS code, name, icons, images or wording.

## Branches and PRs
- `main` = released state; `dev` = integration. Never push to `main` or `dev` directly.
- One feature/fix = one branch from `dev` = one PR to `dev`. Merge it (squash ok) only when Claude and
  Codex both find no problems and CI is green; then start the next from the updated `dev`. Do not stack
  PRs on unmerged branches.
- When a chunk is done (a usable build), open `dev` → `main`, get it reviewed the same way, merge.

## Repo map
- §§192–193 src/ui/backup-manager.tsx and src/backup-upload.ts manage private snapshots and guard uploads against concurrent changes. Tests in test/backup-{manager,upload}.test.*.
- §§190–191 src/backup-cipher.ts and src/backup-client.ts authenticate and transfer individual snapshots. See test/backup-{cipher,client}.test.ts.
- §189 worker/backup and src/backup-protocol.ts store opaque backup generations. worker/private-storage.ts shares transport checks with §173. See test/worker/backup-store.test.ts.
- §§186–188 src/backup-{snapshot,restore,commit}.ts validate one snapshot, prepare local rows and restore to an empty database. See corresponding tests.
- §§182–185 src/backup-{history,session,personal,templates}.ts validate saved history, citations, folders, linked tasks, notes, people and recap settings. See matching test/backup-*.test.ts.
- §181 src/backup-transcript.ts validates speaker and transcript records. See test/backup-transcript.test.ts.
- §180 src/backup-scope.ts and src/backup-preferences.ts inventory local stores and validate portable mode and display settings. See test/backup-scope.test.ts and test/backup-preferences.test.ts.
- §179 src/ui/cloud-recording.tsx, src/audio/archive-prepare.ts and src/lifecycle/controller.ts bind a new recording to explicit foreground transfer consent. See test/archive-manager.test.tsx, test/archive-groups.test.ts and test/lifecycle-controller.test.ts.
- §178 src/audio/archive-restore.ts restores single intervals for independent playback in audio settings. See test/archive-restore.test.ts and test/archive-manager.test.tsx.
- §177 src/ui/archive-manager.tsx and src/audio/archive-catalog.ts manage the private recording list and removal. See test/archive-manager.test.tsx and test/archive-catalog.test.ts.
- §176 src/audio/archive-groups.ts links local sessions to private archive groups and queues deletion in Dexie v27. See test/archive-groups.test.ts.
- §175 src/audio/archive-upload.ts reads committed blocks via archive-source.ts, independently of recording. See test/archive-upload.test.ts.
- §174 src/audio/archive-cipher.ts and archive-client.ts encrypt, verify and transfer individual recording blocks. Tests in test/archive-{cipher,client}.test.ts.
- §173 worker/archive and src/archive-protocol.ts store encrypted audio intervals. See test/worker/archive-store.test.ts.
- §172 src/shortcut-photo.ts and src/ui/shortcut-receiver.tsx import private photos into chat-photo. See test/shortcut-photo.test.ts and test/history.test.tsx.
- §171 worker/shortcut stores one encrypted JPEG for five minutes. See test/worker/shortcut-photo.test.ts.
- §170 src/ui/tab-audio.tsx and src/lifecycle/controller.ts own optional private browser audio. src/stt/tab-link.ts binds channel and recognition shutdown.
- §169 src/live-question.ts filters tab evidence before ranking. src/followup.ts stops live draft and agent excerpts at a tab turn.
- §168 src/cues/engine.ts separates utterances and reference fragments. src/lifecycle/controller.ts excludes restored tab rows from automatic cues and minutes. See cue-engine and lifecycle-controller tests.
- §167 src/translate/live.ts owns per-pairing tab translation consent. src/translate/engine.ts separates context and cancels tab requests within shared limits. See translate, lifecycle-lens and ui-session tests.
- §166 src/lifecycle/lens.ts and src/glasses/transcript-view.ts keep tab captions distinct through wrapping and recovery. See lifecycle-lens and transcript-view tests.
- §165 src/transcript/store.ts separates mic and tab speech. Keep optional source on restore, phone and exports. See transcript-store, voice-model, lifecycle-controller and ui-session tests.
- §164 src/stt/tab-intake.ts isolates tab recognition startup, loss and teardown. See test/tab-intake.test.ts.
- §163 src/stt/tab-clock.ts maps approved tab audio to remote PCM. Boundary tests in tab-clock, deepgram and soniox tests.
- §162 browser-extension/tab-audio.ts and tab-pcm.ts capture a single tab. See test/tab-audio.test.ts, tab-pcm.test.ts and browser-panel.test.ts.
- §161 src/browser-audio.ts handles flow control and ordered phone acceptance in browser-channel.ts. See test/worker/browser-channel.test.ts.
- §160 src/browser-protocol.ts, src/browser-image.ts and worker/browser/index.ts separate audio from images. See test/browser-image.test.ts and test/worker/browser-relay.test.ts.
- §159 worker/browser/invite.ts handles optional email pairing with browser-channel.ts. See test/browser-invite.test.ts and test/worker/browser-relay.test.ts.
- §158 src/ui/browser-receiver.tsx pairs once per screenshot in chat-photo.tsx. See test/history.test.tsx.
- §157 browser-extension builds the private screenshot side panel. See test/browser-capture.test.ts, browser-panel.test.ts and relay-origin.test.ts.
- §156 src/browser-channel.ts and browser-image.ts handle ephemeral HPKE image transfers. See test/browser-image.test.ts and test/worker/browser-channel.test.ts.
- §155 worker/browser and src/browser-protocol.ts provide the private browser relay. See test/worker/browser-relay.test.ts.
- §154 extension/embedded.ts, frames.ts, dispatch.ts and permission.ts bind one optional PowerPoint frame. Tests in test/embedded.test.ts.
- §153 extension/ builds a standalone Chromium presenter into extension/dist. See test/presenter-extension.test.ts and worker/slides/README.md.
- §152 src/presenter-session.ts manages the presenter side of §149. Tests in test/presenter-session.test.ts and test/worker/slides-relay.test.ts.
- §151 src/pptx-notes.ts reads local speaker notes for the presenter. src/office.ts shares Office part resolution with Excel. Tests in test/pptx-notes.test.ts and test/excel-import.test.ts.
- §150 src/slide-session.ts, ui/slides.tsx and lifecycle/slide-reader.ts bind phone and lens controls to §149. Tests in slide-session, ui-slides, lifecycle-controller and worker/slides-relay.
- §149 worker/slides and src/slide-protocol.ts implement private pairing and slide relay. See test/worker/slides-relay.test.ts.
- §145 db.ts, recap-store.ts and ui/{home,recap}.tsx track speaker edits until a verified recap is published. Tests in recap-job, session-chat and ui-session.
- §144 src/stt/learn-voice.ts, live-voice.ts and ui/live-speakers.tsx register manually selected speech locally with fresh consent. Tests in voice-model and ui-session.
- §143 src/stt/{live-voice,voice-evidence,voice-windows}.ts, lifecycle/controller.ts and ui/{live-voice,live}.tsx handle temporary speaker estimates. Tests in voice-evidence, voice-windows, voice-model, lifecycle-controller and ui-session.
- §142 src/ui/voice-enrollment.tsx, voice-profiles.ts and db.ts handle permission and per-mode profiles. Lifecycle.reserveVoice owns phone capture. stt/voice-capture.ts, voice-worker.ts and voice-samples.ts handle local quality and inference. Tests in voice-enrollment, voice-samples, voice-model and lifecycle-controller.
- §141 src/stt/model.ts and src/ui/speech-model.tsx manage two independent models. voice-model.ts and voice-worker.ts check local speaker inference. Tests in voice-model, voice-worker and ui-speech-model.
- §140 src/audio/archive*.ts and src/ui/audio-archive.tsx handle local recording and playback. Lifecycle in src/lifecycle/controller.ts, deletion in db.ts and retention.ts, WAV in stt/gemini-wav.ts. Tests in audio-archive*.test.* and lifecycle-controller.test.ts.
- §139 src/stt/hosted-{request,tags}.ts and gemini.ts share batch capture. src/recording.ts handles replay. src/ui/speech-context.tsx displays separate session context. Tests in test/hosted*, gemini, recording and lifecycle-controller.
- §138 src/stt/gemini*.ts handle Gemini speech, detection, WAV and guarded HTTP. segmented.ts shares recovery and dictation shutdown with Realtime. Tests in test/gemini*.test.ts and test/gemini-ui.test.tsx.
- §137 src/stt/realtime.ts, realtime-socket.ts and realtime-worker.ts connect OpenAI speech. speech-detector.ts and local-audio.ts share packaged VAD with local-worker.ts. convert.ts, handoff.ts, pump.ts and turns.ts track samples, handoff and ordered commits. Tests in realtime-audio, realtime-socket, local-audio and ui-settings.
- §134 src/ui/agents.tsx and store.ts bind automatic recap sharing to settings and a Dexie v22 grant. Lifecycle, postprocess.ts, recap-store.ts and terminal.ts check the destination and source before sharing. Tests in postprocess, recap-job, lifecycle-controller, ui-settings and ui-session.
- §133 src/ui/recap.tsx and src/terminal.ts handle manual recap sharing. Tests in ui-session and threads.
- §132 src/ui/live.tsx, src/ui/controller.ts and src/lifecycle/controller.ts use recentSpeech in src/followup.ts and agent-reader.ts for manual agent requests. Tests in ui-session and lifecycle-controller.
- §131 src/dictation.ts and src/lifecycle/{controller,ask-tile}.ts handle extended voice commands. Tests in lifecycle-controller and ui-settings.
- §130 src/lifecycle/ask-tile.ts uses src/threads.ts for idle Hermes thread selection and creation. Tests in lifecycle-controller.
- §129 src/threads.ts and src/ui/threads.tsx share native Hermes threads across Ask and Terminal. Tests in threads and ui-terminal.
- §126–127 src/lifecycle/agent-reader.ts displays phone replies on idle glasses and shares agent attribution with src/lifecycle/ask-tile.ts for lens Terminal. Tests in agent-reader, lifecycle-controller and ui-terminal.
- §128 src/ui/phone-chat.tsx shares src/ui/terminal.tsx with Terminal. Idle routing in src/lifecycle/controller.ts and ask-tile.ts. Tests in ui-terminal and lifecycle-controller.
- §121 src/terminal.ts and src/ui/terminal.tsx share agent checks and stream consumption. Tests in terminal and ui-terminal.
- §136 src/cues/agent-route.ts shares Terminal transport with mode cues and actions. Tests in agent-route, cue-engine, cue-prompts, terminal, lifecycle-controller, cue-view and ui-settings.
- §120, §135 src/agent.ts and src/ui/agents.tsx use providers and config. Tests in agent and ui-settings.
- §119 src/lifecycle/session-ring.ts handles live text entry with controller, lens, db, live and sessions. Tests in lifecycle-controller, ui-session and db.
- §118 src/glasses/ring-input.ts and ring-english.txt (docs/licenses/ring-english.md), src/lifecycle/ask-tile.ts. Tests in ring-input, input, lifecycle-controller and ui-settings.
- §117 src/stt/fallback.ts routes live audio during recovery. Tests in stt-fallback, deepgram, soniox, lifecycle-controller, translate-controller and ui-speech-model.
- §116 recognition selection in src/config.ts and src/ui/speech-model.tsx. Local shutdown in src/stt/session.ts, local.ts and src/dictation.ts. Tests in local-*, lifecycle-controller, translate-controller, recording-audio and ui-speech-model.
- §108 presentation answers in src/lifecycle/presentation-preview.ts, src/ui/presentation-question.tsx and src/cues/references.ts. Tests in presentation-preview, ui-presentation-question and lifecycle-controller.
- §113 audience lens in src/lifecycle/audience-reader.ts and controller, driven by src/ui/audience.tsx. Tests in lifecycle-controller, ui-audience and strings.
- §112 phone presenter in src/audience.ts and src/ui/audience.tsx. Test in test/ui-audience.test.tsx.
- §111 guest page in worker/audience/page/ with guest.tsx, guest-api.ts and assets.ts in worker/audience/. Tests in test/audience-guest.test.ts and test/worker/audience-route.test.ts. Run npm run build:guest before direct Vitest runs.
- §110 audience API in worker/audience/ with shared src/secret-formats.ts and test/worker/audience-contract.test.ts in the audience-worker Cloudflare pool.
- §109 lens transliteration in vite.config.ts, src/glasses/text.ts and src/voice-script.ts. Test in test/voice-script.test.ts.
- §107 voice following in src/voice-script.ts and src/lifecycle/presentation.ts. Tests in voice-script, lifecycle-controller and ui-script.
- §106 presentation shortcuts in src/ui/home.tsx, src/ui/hub.tsx and src/lifecycle/controller.ts. Tests in ui-script, ui-settings and lifecycle-controller.
- §105 manual lens in src/lifecycle/script-reader.ts, src/script-worker.ts and shared src/glasses/reader-text.ts. Tests in lifecycle-controller, ui-script, strings and script.
- §104 presentation scripts in src/script.ts, src/ui/presentation.tsx and Dexie v20. Shared PDF readers omit generated labels on request. Tests in test/script.test.ts, test/ui-script.test.tsx and test/pdf-import.test.ts.
- §103 private mail booking and cancellation in src/reminder-mail.ts, Today controls in src/ui/tasks.tsx. Tests in test/reminder-mail.test.ts and test/ui-reminder-mail.test.tsx.
- §102 private email fallback in worker/reminder/ with shared worker/form.ts and test/worker/reminder-mail.test.ts in its own Cloudflare pool.
- §101 local timed reminders in src/reminders.ts, Dexie v19 in src/db.ts, Today editor in src/ui/tasks.tsx, lifetime in src/ui/app.tsx, delivery via both controllers and src/glasses/renderer.ts. Tests in test/reminders.test.tsx and test/renderer.test.ts.
- §100 timed briefs in src/agenda.ts and src/ui/agenda.tsx. Lens eligibility in src/lifecycle/briefs.ts, gestures in hub.ts and controller.ts. Tests in test/ui-agenda.test.tsx, test/lifecycle-controller.test.ts and test/ui-settings.test.tsx.
- §99 Dexie v18 briefPreferences in src/db.ts, local briefing in src/daily.ts, src/ui/daily.tsx, home.tsx and tasks.tsx. Interval and UI tests in test/daily.test.ts and test/ui-agenda.test.tsx.
- §98 lens calendar in src/lifecycle/calendar.ts and hub.ts, temporary ranges in src/agenda.ts, Dexie v17 lensPreferences. Tests in test/ui-agenda.test.tsx and test/renderer.test.ts.
- §97 agenda in src/agenda.ts and src/ui/agenda.tsx, wired in src/main.ts. Tests in test/ui-agenda.test.tsx, startup, screen and cue-engine.
- §96 phone calendar connection in src/calendar-connection.ts and src/ui/calendar.tsx. Tests in test/ui-calendar.test.tsx. Private build only.
- §95 calendar auth in worker/index.ts, google.ts and pair.ts. Separate worker/wrangler.jsonc, test/worker/calendar-auth.test.ts via the Cloudflare project in vitest.config.ts. No phone imports or deployment.
- §94 meeting snapshots in src/meeting.ts, Dexie v16 in src/db.ts. Lifetime in lifecycle/controller and lens, dispatch checks in cues/engine and llm/client. Synthetic lifecycle-controller and llm-client tests.
- §93 primary event reader in src/calendar.ts, prompt boundaries in src/cues/engine.ts and prompts.ts. Tests in test/calendar.test.ts, cue-engine and llm-client.
- §92 reversible merging in src/db.ts, src/ui/folders.tsx, src/ui/sessions.tsx and src/ui/merged.tsx. Tests in test/db.test.ts and test/ui-session.test.tsx.
- §91 local menu guide in src/manual.ts and src/ui/manual.tsx, integrated into history, phone-chat and ask-tile. Tests in manual, history and lifecycle-controller.
- §90 first-day guides in src/ui/discovery.tsx, onboarding and home. Tests in test/ui-session.test.tsx.
- §89 settings by sentence in src/settings-draft.ts and src/ui/settings-sentence.tsx. Shared §54 request in src/generate-mode.ts. Tests in test/settings-draft.test.ts, ui-settings and lifecycle-controller.
- §88 chat correction in src/memory-correction.ts, src/ui/phone-chat.tsx and src/lifecycle/ask-tile.ts. Tests in test/memory-correction.test.ts, history and lifecycle-controller.
- §87 memory import in src/memory-{extract,worker,merge,store,job}.ts and src/ui/memory-import.tsx, shared worker lifecycle in src/worker-job.ts. Tests in test/memory-*.test.ts(x).
- §86 saved document questions in src/ui/library-question.tsx and src/library-{search,worker,rank,proof,call,sections}.ts. Tests in test/library-*.test.ts(x).
- §85 local Excel and CSV totals in src/sheet-range.ts, src/sheet-sum.ts, src/sheet-sum-worker.ts, src/sheet-sum-job.ts and src/ui/sheet-sum.tsx. Tests in test/sheet-sum*.test.ts(x) and test/excel-import.test.ts.
- §84 Excel in `src/excel-import.ts` and `src/excel-worker.ts`, shared §82 ZIP and XML in `src/office.ts`. Tests in `test/excel-import.test.ts`, `test/excel-import-ui.test.tsx`.
- §83 local PDF text and worker lifetime in `src/pdf-import.ts` and `src/pdf-reader.ts`, `src/pdf-worker.ts` decoder limits and packaged licenses in `vite.config.ts`. Tests in `test/pdf-import.test.ts` and `test/pdf-import-ui.test.tsx`, real decoder regression in `test/pdf-decoder.test.ts`.
- §82 DOCX extraction in `src/word-import.ts` and `src/word-worker.ts`, shared validation in `src/file-text.ts`, picker in `src/ui/files.tsx`. Tests in `test/word-import.test.ts`, `test/word-import-ui.test.tsx`.
- §80 recording import uses `src/ui/recording.tsx`, `src/recording.ts`, `src/recording-worker.ts` and `src/audio/recording.ts`. Tests in `test/recording.test.tsx` and `test/recording-audio.test.ts`.
- `src/import-session.ts` and `src/ui/import-session.tsx` import reviewed transcripts (§79), sharing the picker in `src/ui/files.tsx`. Tests in `test/import-session.test.tsx`.
- `src/ui/sessions.tsx` and `src/ui/theme.css` show §78 list progress and reuse §23–24 exports. Tests in `test/ui-session.test.tsx`.
- `src/chat-photo.ts` and `src/ui/chat-photo.tsx` prepare one photo for §73 phone chat. Tests in `test/chat-photo.test.ts`, `test/history.test.tsx`, `test/lifecycle-controller.test.ts` and `test/llm-client.test.ts`.
- `src/phone-voice.ts` and `src/ui/phone-voice.tsx` handle local phone voice mode (§72) with the lifecycle mic gate. Tests in `test/phone-voice.test.ts`, `test/history.test.tsx` and `test/lifecycle-controller.test.ts`.
- `src/ui/chat-session.tsx` picks and monitors a saved session for §70 in `src/ui/phone-chat.tsx`, sharing §29 questions in `src/ui/session-chat.tsx`. Tests in `test/history.test.tsx` and `test/session-chat.test.tsx`.
- `src/dictation.ts` and `src/ui/dictation.tsx` isolate live, phone chat and task spoken input (§62, §71, §77), tested in `test/lifecycle-controller.test.ts` and `test/ui-session.test.tsx`.
- `src/ui/live-controls.tsx` recognizes typed session controls (§57) for the live controller and cue engine. Tests in `test/ui-session.test.tsx`, `test/lifecycle-controller.test.ts` and `test/cue-engine.test.ts`.
- `src/generate-mode.ts` validates one-call mode suggestions for `src/ui/modes-ui.tsx` (§54), covered by `test/lifecycle-controller.test.ts` and `test/ui-settings.test.tsx`.
- `src/ui/live.tsx` edits temporary guidance (§55) for `src/lifecycle/controller.ts` and `src/cues/engine.ts`. Tests in `test/ui-session.test.tsx` and `test/lifecycle-controller.test.ts`.
- `src/live-speakers.ts` and `src/ui/live-speakers.tsx` live participant assignments (§61), tested in `test/lifecycle-controller.test.ts` and `test/ui-session.test.tsx`.
- `src/live-memory.ts` selects cross-mode records via `src/history.ts` (§59). Tests in `test/lifecycle-controller.test.ts` and `test/ui-session.test.tsx`.
- `src/live-question.ts` selects live evidence for `src/followup.ts` and `src/ui/live-question.tsx` (§56). Tests in `test/lifecycle-controller.test.ts` and `test/ui-session.test.tsx`.
- `src/cues/references.ts` mode reference checks (escaped keys in src/config.ts and test/document-credentials.test.ts) and worker lifetime including §58 cited live answers in `src/followup.ts` and `src/ui/live-question.tsx`, `src/reference-worker.ts` and `src/reference-rank.ts` rank local passages via `src/history-terms.ts` (§53).
- `src/files.ts` local text storage and validation, `src/ui/files.tsx` import, browse and mode references (§51–52), `test/files.test.tsx`. Document folders (§81) in `src/ui/file-folders.tsx` and `test/file-folders.test.tsx`.
- `src/notes.ts` local profile and notes, `src/ui/notes.tsx` editor and search (§49), `test/notes.test.tsx`.
- `src/people.ts` identity links and source queries, `src/ui/people.tsx` phone directory, profiles and category search (§46–48, §50), `test/people.test.tsx`.
- `src/cues/portrait.ts` optional Wikimedia evidence, attribution and bounded Gray8 decoding for named cues (§43), `test/portrait.test.ts`.
Keep this map current: update it in the same PR whenever you add, remove, move or repurpose a file or
module.
- `docs/PERSONAL_AGENT.md` personal memory scope (§20), retrieval proposal and evaluation cases.
- `src/session-chat.ts` and `src/ui/session-chat.tsx` saved conversation Q&A, corrections and Apply (§29), `test/session-chat.test.tsx` synthetic cases. Uses the guarded actions requests in `src/followup.ts`.
- `src/followup.ts` and `src/ui/followup.tsx` follow-up generation and phone handoff (§28), `src/ui/export-job.tsx` shared export lock and recovery (§23), `test/followup.test.tsx` draft checks.
- `src/postprocess.ts` detached End jobs, `src/transcript/review.ts` terminology and attribution checks, `src/ui/postprocess.tsx` review and progress, `test/postprocess.test.tsx` lifecycle and evidence (§34).
- `src/recap.ts`, `src/recap-catalog.json` windowing, evidence and templates, `src/recap-job.ts` daily-only requests, `src/recap-store.ts` publication and actions, `src/ui/recap.tsx` saved recap and mode preferences (§27). `test/recap*` synthetic examples and job tests.
- `src/main.ts` entry, bridge/storage startup, pending deletion recovery and retry (`test/startup.test.ts`). `src/host.ts` single SDK bridge shared by the main and
  translate controllers (ownership, start-up page vs rebuild).
- `src/weather.ts` optional idle weather (§45), `src/ui/weather.tsx` consent and attribution, `test/weather.test.ts` timing and data boundaries.
- `src/cues/code-answer.ts` and `src/ui/code-answer.tsx` phone code blocks (§64), tested in `test/cue-engine.test.ts`, `test/lifecycle-controller.test.ts` and `test/ui-session.test.tsx`.
- `src/mode-suggestion.ts` local mode suggestions (§65), displayed by `src/ui/home.tsx` and tested in `test/ui-session.test.tsx`.
- `src/lifecycle/ask-tile.ts` idle voice questions (§63), tested in `test/lifecycle-controller.test.ts`.
- `src/lifecycle/hub.ts` idle tools, clock, sleep and task pages (§38), `src/ui/hub.tsx` settings, `test/hub.test.ts` layout and preference checks.
- `src/lifecycle/reader.ts` saved session picker and paged local lens reader (§36).
- `src/lifecycle/` session controller (start/pause/end, flush, checkpoints, recovery) and lens state.
- `src/stt/model.ts` offline speech model verification and storage (§114), `src/ui/speech-model.tsx` phone management, `test/{speech-model.test.ts,ui-speech-model.test.tsx}`.
- `src/stt/local.ts`, `local-worker.ts`, `local-audio.ts` on-device engine, Worker and VAD (§115). `test/local-*.test.ts`, `docs/licenses/` packaged notices. CI skips optional Node GPU download.
- `src/stt/` Deepgram and Soniox streaming, shared sample timeline in `timeline.ts`, budget, self-check. `src/stt/session.ts` controls STT replacement and shutdown for conversation and translation (`test/stt-session.test.ts`). `src/audio/` mic input.
- `src/llm/` OpenAI-compatible client, check and token pricing (pricing.ts). `src/ui/prices.tsx` per-model rate settings. `src/cues/` cue engine, context, prompts, §41/60 web-answer.ts speech boundary and spoken/typed search decision, §42 named.ts automatic name checks and background lookup (test/named.test.ts).
- `src/translate/` translation mode and live conversation translation (`live.ts`). `src/transcript/` transcript window store.
- `src/glasses/` layout, text measurement (pretext), paging, screens, renderer/writer to the SDK.
- `src/ui/` phone UI (Preact + Ionic ios mode): app, pages, store, controller interface, fake controller.
  `app.tsx` hosts §66 tabs and coordinates full data deletion with `store.ts` and resets all tabs via `nav.ts`, which tracks each tab’s transitions for §25.
- `src/config.ts` settings schema (zod), storage, key-to-origin binding. `src/providers.ts` provider
  presets; `WHITELIST` must equal app.json's network whitelist (tested). `src/modes.ts` modes. `src/db.ts` Dexie tables, atomic session and daily call reservations, pending deletion and private-mode opt-out markers. `src/status.ts` status texts and refusals.
- `test/` vitest (happy-dom per file for UI), `test/helpers/` fakes. `test/dependencies.test.ts` checks
  direct dependency pins against resolved versions. `app.json` Even Hub manifest
  (network whitelist).
- `src/search.ts` §40 search transport and daily reservations, `src/ui/search.tsx` search settings and connection tests. Coverage in `test/search.test.ts` and `test/ui-search.test.tsx`.
- `src/history-answer.ts` evidence and single-attempt phone question stages, `src/history-terms.ts` bounded search terms and local word matching, `test/history-answer.test.tsx` coverage.
- `src/answer-markdown.ts` projects §69 chat answers into inert elements for `src/ui/answer-markdown.tsx`. Tests in `test/history.test.tsx` and `test/lifecycle-controller.test.ts`.
- `src/chat-history.ts` and `src/ui/chat-history.tsx` opt-in phone history and expiry (§68), tested in `test/db.test.ts`, `test/history.test.tsx` and `test/lifecycle-controller.test.ts`.
- `src/phone-chat.ts` and `src/ui/phone-chat.tsx` typed chat (§67) and optional photo answer delivery through `src/lifecycle/lens.ts` (§74), tests in `test/history.test.tsx` and `test/lifecycle-controller.test.ts`.
- `src/history.ts` local retained-source lookup, `src/ui/history.tsx` phone results, `test/history.test.tsx` coverage.
- `src/folder-overview.ts` and `src/ui/folder-overview.tsx` provide cited folder synthesis (§75) via recap-job. Tests in `test/recap-job.test.tsx`, `test/db.test.ts`, and `test/ui-session.test.tsx`.
- `src/ui/weekly.tsx` combines local tasks and minutes with the §76 weekly view of the same cited synthesis. Tests in `test/ui-session.test.tsx` and `test/recap-job.test.tsx`.
- `src/ui/folders.tsx` manages local conversation folders and batch moves (§22), tested in `test/ui-session.test.tsx` and `test/db.test.ts`.
- `test/ui-session-filter.test.tsx` exercises the real Ionic segment, folder select and batch checkboxes.
- `test/ui-mode-nav.test.tsx` exercises mode and transcript editing with Ionic's real navigation stack.
- `src/documents.ts`, `src/document-worker.ts` render §24 exports, `src/document-modules.d.ts` and `vite.config.ts` provide lazy font coverage. `public/NotoSansJP-LICENSE.txt` ships with the app. `test/documents.test.ts` checks generation.
- `src/tasks.ts` saved action and task transactions, `src/ui/tasks.tsx` shared controls, due dates, task list and foreground recovery of interrupted write notices (§26, mounted by the app shell).
- `src/transcript/cleanup.ts` and `src/ui/cleanup.tsx` local transcript cleanup (§30), fixtures in `test/cleanup-cases.json`, tests in `test/cleanup.test.ts` and `test/ui-session.test.tsx`.
- `src/place.ts` one-shot coarse location, consent and place edits, `src/ui/place.tsx` phone settings and header (§35).
- `src/retention.ts` Dexie retention and expiry, `src/ui/retention.tsx` scheduling and policy settings (§31).
- `src/ui/transcript-edit.tsx` saved participant and speech drafts (§25), persisted atomically in `src/db.ts`.

## Commands
- Node 22.19+ or Node 24 for the Worker test pool. `npm ci` install. `npm run dev` Vite dev server. Phone-less demo only at `?demo=1` in dev (memory settings, no key entry).
- `npm run check` = `biome check . && tsc --noEmit && vitest run`. `npm run fix` applies Biome fixes.
- `npm run qr -- http://<lan-ip>:5173` sideload to the Even app. `npm run pack` builds
  `g2-live-captions.ehpk` (app name <= 20 chars).

- §122 src/lifecycle/ask-tile.ts shares dictation and ring input with Terminal. See lifecycle-controller and ui-settings tests.
- §125 src/openclaw-approval.ts binds Gateway operations to a Terminal command. Tests in openclaw-approval, gateway and lifecycle-controller.
- §124 src/gateway.ts checks OpenClaw device pairing from src/ui/agents.tsx with the browser SDK. Tests in gateway and ui-settings.
- §123 src/approval.ts checks identity and display constraints. src/runs.ts handles Hermes Runs for the lens. Tests in approval and lifecycle-controller.
- §146 voice-profiles.ts, stt/live-voice.ts, ui/voice-enrollment.tsx and ui/chat-history.tsx enforce fixed anonymous voice expiry with a separate Dexie v26 clock. Tests in voice-enrollment and lifecycle-controller.
- §147 worker/script is the dedicated, undeployed presentation script Worker. worker/form.ts bounds raw UTF-8. Test in test/worker/script-service.test.ts using the script-worker project.
- §148 src/script-transfer.ts, ui/script-transfer.tsx and ui/presentation.tsx handle explicit remote script previews, conditional removal and import to a local draft. Standard SCRIPT_WORKERS stays empty. Tests in script-transfer, ui-transfer and ui-script.

- §§194–195 src/ui/backup-manager.tsx restores via src/backup-commit.ts. src/backup-appearance.ts projects optional display settings. See test/backup-store-ui.test.ts and test/backup-manager.test.tsx.

- §196 src/hindsight.ts projects eligible microphone words and checks asynchronous Hindsight receipts. test/hindsight.test.ts covers isolation, payloads and failure paths.

- §197 src/ui/hindsight-settings.tsx manages a revision-bound connection in src/config.ts. See test/hindsight-settings.test.tsx.

- §198 src/hindsight-send.ts reserves a send on the session row. src/ui/hindsight-export.tsx presents the preview from session exports. See test/hindsight-{send,export}.test.*.

- §199 src/hindsight-auto.ts checks mode consent for new conversations at start and normal end. See test/lifecycle-controller.test.ts and test/ui-settings.test.tsx.

- §200 src/bookmarks.ts handles one read-only search against Raindrop or a private Karakeep origin. See test/bookmarks.test.ts.

- §§201–202 src/ui/hindsight-settings.tsx shares credential editing with bookmarks. src/ui/bookmark-ask.tsx selects a source and shows its link. src/phone-chat.ts isolates the question. See test/bookmark-{settings,ask,prompt}.test.*.
- §§203–204 src/drive-doc.ts projects the reviewed recap into Docs requests. worker/drive/index.ts and worker/index.ts bind separate Google scopes to worker/pairing.ts and worker/google.ts. See test/drive-doc.test.ts and test/worker/{drive,calendar}-auth.test.ts.
- §§205–206 src/calendar-connection.ts and src/ui/calendar.tsx bind separate Calendar and Drive clients to the shared pairing flow. src/drive-delivery.ts handles private Docs creation, recovery and revision-bound writes. Tests in test/ui-drive.test.tsx and test/drive-delivery.test.ts.
- §207 src/drive-send.ts reserves a document on the session. src/ui/drive-export.tsx reviews it before writing. src/ui/use-export.ts owns the lifetime shared with Hindsight. See test/drive-export.test.tsx.
- §§208–209 src/onedrive-word.ts reuses the local Word renderer. worker/onedrive binds a separate Microsoft app to worker/pairing.ts, pair.ts and envelopes.ts. Tests in test/onedrive-word.test.ts and test/worker/onedrive-*.test.ts.

- §210 src/calendar-connection.ts and src/ui/calendar.tsx share pairing mechanics with independent OneDrive credentials and manual consent removal. See test/ui-onedrive.test.tsx.

- §211 src/onedrive-delivery.ts validates Graph app-folder metadata, creates a Word file without overwriting and verifies the result. See test/onedrive-delivery.test.ts.

- §212 src/onedrive-send.ts reserves one Word file per session. src/ui/onedrive-export.tsx owns preview, consent and outcome in session export. See test/onedrive-export.test.tsx and test/backup-snapshot.test.ts.

- §213 src/vault.ts projects microphone speech into independent local notes and exports Markdown via fflate. src/ui/vault.tsx handles preview, consent, browsing and deletion. See test/vault.test.ts and test/vault-ui.test.tsx.

- §214 src/vault.ts syncVault copies immutable notes into the local library on confirmation in src/ui/vault.tsx, sharing document validation with src/files.ts. See test/vault.test.ts and test/vault-ui.test.tsx.

- §215 src/lifecycle/vault-reader.ts browses local notes from standby with reader pagination. See test/vault.test.ts and test/lifecycle-controller.test.ts.
- §216 src/vault-pin.ts and src/ui/pin-panel.tsx grant automatic cues a revocable excerpt. See vault, cue-engine, lifecycle-controller and ui-session tests.
- §217 src/vault.ts checks mode consent before local automatic notes. See vault, lifecycle-controller and ui-settings tests.
- §§242–243 src/google-task-{read,items,observation}.ts, src/task-import.ts and src/ui/task-inbox.tsx read the selected list and verify individual approvals. Tests in test/google-task-{items,observation,import,inbox}.test.ts.
- §241 src/ui/google-task-picker.tsx and src/task-choice.ts handle phone list selection and atomic replacement. See test/google-task-{picker,choice}.test.ts.
- §240 src/google-task-account.ts checks the Google Tasks connection generation (Dexie v35). Pairing uses src/calendar-connection.ts and src/ui/calendar.tsx with an independent origin and scope. See test/google-task-*.test.ts.
- §239 src/google-task-lists.ts fetches and rechecks Google task list choices. See test/google-task-lists.test.ts.
- §238 worker/tasks provides separate Google Tasks authorization. See test/worker/tasks-auth.test.ts.
- §§233–237 src/task-sync.ts, task-apply.ts and task-links.ts compare linked changes and commit confirmed incoming tasks with their local bindings (Dexie v34). See test/task-*.test.ts.
- §232 src/github-grants.ts and src/webdav-submit.ts extend mode consent and delivery to Obsidian with independent connection and grant tables (v33). See test/obsidian-auto.test.tsx.
- §§229–231 src/webdav.ts, src/webdav-submit.ts, src/ui/webdav-settings.tsx and src/ui/github-send.tsx also handle Obsidian Local REST API with a dedicated origin, token and receipt. See test/obsidian*.
- §228 src/github-grants.ts and src/ui/github-auto.tsx also handle independent WebDAV permissions. Dexie v32 davEpoch and davGrants stay local. See test/webdav-auto.test.tsx and test/lifecycle-controller.test.ts.
- §227 src/vault-reservation.ts shares independent GitHub and WebDAV attempts. src/webdav-submit.ts checks the connection and the local reservation. src/ui/github-send.tsx also handles WebDAV previews and verification. See test/webdav-submit.test.ts and test/webdav-send.test.tsx.
- §226 src/ui/webdav-settings.tsx handles connection checks and local removal. Test in test/webdav-settings.test.tsx.
- §225 src/webdav.ts tests conditional creation and verifies WebDAV writes on a dedicated private origin. See test/webdav.test.ts.
- §224 src/ui/github-auto.tsx and src/github-grants.ts manage optional per-mode delivery after local save. Dexie v31 githubGrants and githubEpoch are excluded from backup. See test/github-auto.test.tsx, test/github-grants.test.ts and test/lifecycle-controller.test.ts.
- §223 src/ui/github-send.tsx previews one microphone note. src/github-submit.ts reserves the attempt and records its result. See test/github-send.test.tsx and test/github-submit.test.ts.
- §222 src/ui/github-settings.tsx manages the dedicated connection defined by src/github-connection.ts. See test/github-settings.test.tsx.
- §221 src/github-vault.ts verifies a personal GitHub repository and creates one Markdown file. See test/github-vault.test.ts.
- §220 src/folder-grants.ts stores per-mode directory grants (Dexie v30), lifecycle captures them at start and verifies copies after local auto-save. See vault, vault-ui and lifecycle-controller tests.
- §219 src/ui/folder-panel.tsx and src/vault-directory.ts copy new Markdown files on explicit confirmation. See vault and vault-ui tests.
- §218 src/ui/markdown-panel.tsx reviews selected Markdown files for transactional local import via src/vault.ts. See vault and vault-ui tests.
- §§244–245 src/google-task-create.ts and src/ui/task-outbox.tsx handle confirmed creation, uncertain outcomes and explicit recovery. See test/google-task-{create,outbox}.test.ts.
- §§246–247 src/google-task-conditional.ts, src/google-task-linked.ts and src/ui/google-task-changes.tsx handle reviewed edits, deletion and recovery. See test/google-task-{conditional,linked,changes}.test.ts.
- §248 src/google-task-lens.ts binds the phone credential to read-only browsing in src/lifecycle/task-columns.ts and hub.ts. See test/google-task-{browse,lens}.test.ts.
- §§249–251 src/todoist-projects.ts discovers personal projects. src/config.ts isolates the token and src/todoist-account.ts checks the connection generation in Dexie v36. See test/todoist-*.test.ts.
- §252 src/ui/todoist.tsx owns the phone token editor and offline disconnect. src/ui/store.ts guards activation and cleanup. See test/todoist-ui.test.tsx.
- §253 src/ui/task-picker.tsx and src/task-choice.ts are shared by Google Tasks and Todoist. See test/todoist-picker.test.ts.
- §§254–255 src/todoist-projects.ts and src/todoist-observation.ts read active Todoist tasks. Shared approval and UI in src/task-import.ts and src/ui/task-inbox.tsx. See test/todoist-{observation,inbox}.test.ts.
- §256 src/todoist-projects.ts and src/todoist-observation.ts verify completed items. src/ui/task-inbox.tsx and src/task-import.ts handle completion windows and reopening. See test/todoist-{observation,inbox}.test.ts.
- §257 src/todoist-create.ts and src/todoist-projects.ts support Todoist creation and recovery with src/ui/task-outbox.tsx. See test/todoist-outbox.test.ts.
- §258 src/todoist-history.ts, src/todoist-projects.ts, src/task-import.ts and src/ui/todoist-linked.tsx handle deletion evidence and local removal. See test/todoist-{history,removal,removal-ui,observation}.test.ts.
- §259 src/todoist-comparison.ts, src/todoist-projects.ts and src/ui/todoist-linked.tsx compare one linked task. See test/todoist-{comparison,observation}.test.ts.
- §260 src/todoist-edit.ts, src/todoist-projects.ts and src/ui/todoist-linked.tsx handle explicit title and deadline edits and recovery. See test/todoist-edit{,-ui}.test.ts.

- §261 src/caldav-discovery.ts and src/caldav-lists.ts discover task-only collections on the isolated CALDAV_ORIGINS destination. See test/caldav-lists.test.ts.

- §262 src/personal-task-account.ts shares generation checks between Todoist and CalDAV. src/ui/store.ts and src/config.ts enforce credential separation and readback. See test/caldav-{account,store,cross}.test.ts.
- §§263–264 src/ui/todoist.tsx, src/task-choice.ts and src/ui/task-picker.tsx handle phone setup and confirmed CalDAV collection selection. See test/caldav-{ui,picker}.test.ts.
- §§265–266 src/caldav-content.ts uses @sdxc/icalendar for standalone VTODOs. src/caldav-lists.ts and src/caldav-discovery.ts validate task-only REPORT responses and verify individual GETs. See test/caldav-{content,report,read}.test.ts.
- §267 src/ui/todoist.tsx opens the CalDAV inbox. src/ui/task-inbox.tsx and src/task-import.ts handle per-item approval and local binding. See test/caldav-inbox.test.ts.
- §268 src/caldav-create.ts, src/caldav-discovery.ts and src/ui/caldav-outbox.tsx handle one approved creation and reconciliation. See test/caldav-{create,outbox}.test.ts.
- §269 src/caldav-linked.ts, src/ui/caldav-linked.tsx and src/caldav-discovery.ts handle conditional linked updates and deletion. See test/caldav-linked{,-ui}.test.ts.
- §270 src/caldav-evidence.ts verifies deletion receipts from worker/caldav/caldav-journal.ts. See test/caldav-{evidence,journal,removals}.test.ts.
- §271 src/dashboard-package.ts emits optional Widget JSON from vite.config.ts. src/dashboard.ts builds a bounded Japanese brief. worker/dashboard returns static text only.
- §272 src/dashboard-storage.ts serializes verified native writes, interruption recovery and clearing. See src/main.ts and src/ui/store.ts for startup and reset.
- §273 src/dashboard-permission.ts owns the Dashboard grant and cleanup generation in Dexie v38. Backup restore requires the widget off and invalidates existing prompts.
- §274 src/dashboard-data.ts and dashboard-refresh.ts publish selected local snapshots and follow foreground changes. src/ui/dashboard-settings.tsx owns confirmation. Dexie v39 indexes recaps.at.
- §§275–276 src/home-token.ts, home-state.ts and home-read.ts guard dedicated Home Assistant reads. src/ui/home-assistant.tsx handles the account and individual permissions. See test/home-*.test.ts.
- §277 src/home-actions.ts chooses supported operations and src/home-command.ts binds one confirmed POST to the reviewed state. See test/home-{command,control}.test.ts.
- §§278–279 src/tessie-state.ts projects the Tessie response. src/tessie.ts reads one VIN for src/ui/tessie.tsx. See test/tessie-*.test.ts.
- §280 src/tessie-command.ts limits phone-confirmed vehicle operations and verifies the current state before dispatch. See test/tessie-{command,control}.test.ts.
- §§281–282 src/chesly.ts verifies identity and lists accounts for src/ui/chesly.tsx. See test/chesly-*.test.ts.
- §283 src/chesly-inboxes.ts validates mode grants, src/ui/chesly-picker.tsx selects inboxes. See test/chesly-picker.test.ts and test/lifecycle-controller.test.ts.
- §§284–285 src/chesly.ts and src/chesly-messages.ts validate scoped GETs and text. src/ui/chesly-grant.ts checks local permission, src/ui/chesly-reader.tsx shows volatile excerpts. See test/chesly-{scope,grant,reader}.test.ts.
- §286 src/ui/chesly-ask.tsx previews selected messages. src/chesly-ask.ts projects them for src/phone-chat.ts with a fetch guard in src/llm/client.ts. See test/chesly-{projection,request,reader}.test.ts and test/llm-client.test.ts.
- §287 src/agenda.ts supplies a time-only projection to src/dashboard-data.ts and src/dashboard-refresh.ts with opt-in in src/ui/dashboard-settings.tsx. See test/dashboard-next.test.ts.
- §§288–289 src/chesly-suggestions.ts validates quoted evidence and dates. src/ui/chesly-suggestions.tsx reviews candidates and adds individual local tasks via src/tasks.ts. See test/chesly-{suggestions,request,reader}.test.ts.
- §290 src/chesly-daily.ts provides the Dexie v40 daily consent and atomic task receipt. No runner yet. Tests in test/chesly-daily.test.ts and test/backup-commit.test.ts.
- §291 src/chesly-run.ts runs bounded direct-thread processing under §290. test/chesly-run.test.ts covers grant checks, interruption, caps and revalidation. No scheduler yet.
- §292 src/ui/chesly-settings.tsx and chesly-schedule.ts connect daily permission to the foreground runner. src/ui/store.ts invalidates consent on provider changes. See test/chesly-schedule.test.ts.
- §293 src/task-due.ts shares the §101 reminder renderer via src/reminders.ts. Dexie v41 indexes task deadlines. See test/task-due.test.ts.
- §294 src/ui/chesly-ask.tsx manual meeting preparation reuses §286. See test/chesly-reader.test.ts.
- §295 src/ui/chesly-match.tsx compares visible direct chats locally via src/calendar.ts. src/agenda.ts signals the idle card in src/lifecycle/briefs.ts. See test/chesly-reader.test.ts.
- §296 src/ui/chesly-offer.ts owns foreground-only meeting suggestion lifetime, with Home/Today controls in src/ui/agenda.tsx. See test/chesly-reader.test.ts.
- §297 worker/digest owner-only morning mail uses worker/mail.ts shared with §102. See test/worker/digest-mail.test.ts.
- §298 src/digest-client.ts private service inspection and delivery. src/digest-wire.ts shares title, key and morning rules with worker/digest. See test/digest-client.test.ts.
- §299 src/digest-ledger.ts stores local morning authorization and one reservation in Dexie v42. See test/digest-ledger.test.ts and test/backup-commit.test.ts.
- §300 src/config.ts and src/ui/store.ts persist the native digest connection and revoke stale authorization. See test/digest-settings.test.ts.
- §301 runDigest in src/chesly-run.ts shares bounded extraction with runDaily and posts only validated action titles. Tests in test/chesly-run.test.ts.
- §302 src/ui/digest-settings.tsx and chesly-settings.tsx manage independent mail consent. chesly-schedule.ts serializes foreground runs. See test/chesly-schedule.test.ts.
- §303 src/ui/chesly-ask.tsx uses the inbox field in src/ui/dictation.tsx. See test/chesly-reader.test.ts.
- §304 ChatList in src/ui/chesly-reader.tsx reuses session search normalization and reviewed dictation. See test/chesly-reader.test.ts.
- §305 Manual chat pagination in src/chesly.ts and src/ui/chesly-reader.tsx. See test/chesly-reader.test.ts.
- §306 src/chesly-reply.ts prepares one-use DM reply reviews. Transport only. Tests in test/chesly-scope.test.ts.
- §307 src/ui/chesly-reply.tsx handles explicit DM confirmation with EditorVoice. See test/chesly-reader.test.ts.
- §308 src/ui/chesly-draft.tsx local group/email drafts. Test in test/chesly-reader.test.ts.
- §309 Group replies reuse src/chesly-reply.ts and src/ui/chesly-reply.tsx with final membership count check in src/chesly.ts.
- §310 src/lifecycle/inbox-reader.ts is an idle, read-only lens tool. Tests in test/chesly-lens.test.ts and test/lifecycle-controller.test.ts.
- §311 InboxReader uses Dictation and the phone chat filter in src/chesly-messages.ts.
