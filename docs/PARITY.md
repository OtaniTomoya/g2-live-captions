# IRIS parity matrix

Every IRIS feature found in public sources (inventory 2026-12-14, 195 items) mapped to this app.
Phase: P0 = MVP (in-conversation core), P1 = after-session & daily, P2 = advanced input/presentation/agent, P3 = integrations/desktop/backend, N/A = commercial or superseded.
Mixed rows are split (suffix a/b/…); each sub-row has its own phase. Every P0 row names the SPEC section(s) that define it.
Rule: reproduce behaviour, never IRIS code, names, wording, icons or images. Labels are our own Japanese.
Status (2026-12-15): 0.3.0 merged to `main` at `f975c48` (2026-12-15). §120 agent connections and checks. §119 live ring questions and session notes. §118 ring typing for idle Ask. §117 automatic speech fallback. §116 always-local recognition. §115 local recognition engine and compatibility check. §114 adds offline model acquisition only. No distribution or device acceptance yet. App 0.3.0 includes the P0 rows except for price estimates in I-147 (with SPEC §16 translation, §17 full build, §18 live minutes); device acceptance (including I-137a) pending until P1–P3 are complete. P1 started (§19, parts of I-101 and I-103). §20.1 local lookup and extractive phone answers (I-157, expanded in §33). §23–24 add text, PDF and Word exports with optional cues (I-154). §29 adds cited session chat, previewed corrections and local speaker swaps (I-156, part of I-151). §28 adds follow-up drafts (I-155, I-042, host mail handoff pending device verification). §27 adds cited saved recaps and templates (I-090c, I-153, part of I-101). §26 adds saved action states and local tasks (I-162, parts of I-105 and I-163). §30 adds local filler and terminology review (I-168, manual part of I-141). §25 adds participants, named exports and saved transcript corrections (I-102, parts of I-168, I-101 and I-151). Device file handoff and iOS memory limits remain unverified. §22 adds local folders and batch moves (I-103 partial). §21 adds an app storage estimate warning (I-118 partial, device free space unavailable). P2/P3 implementation pending. Mark progress here when a phase ships. Development after 0.3.0 adds I-147 token cost estimates (§12), local conversation retention (§31), private mode (§32), expanded history questions (§33), post-session processing (§34), optional session locations (§35), a saved conversation reader (§36), phone recording with lens off (§37), optional idle tools with local tasks (§38), live Japanese translation (§39), web search connections (§40), web-assisted answers (§41), named cues (§42), optional portraits (§43), Soniox recognition (§44), optional idle weather with distinct age and failure indicators (§45), phone people pages (§46), local memory categories (§47–48), personal profile and notes (§49), saved speech and cue bookmarks (§50), local text files (§51), mode reference selection (§52), live passage lookup (§53), mode generation (§54), live guidance (§55), live questions (§56), local conversation controls (§57), cited mode excerpts (§58), personal memory (§59), web evidence in live questions (§60), live speaker labels (§61), live dictation (§62), glasses questions (§63), code answers (§64), local mode suggestions (§65), Today, Ask and Memory tabs (§66), typed phone chat (§67), opt-in 48-hour chat history (§68), Markdown in phone answers (§69), saved conversation attachments (§70), phone chat dictation (§71), voice mode (§72), chat photos (§73) live lens answers to photo questions (§74), local folder overviews (§75), weekly review (§76), task dictation (§77), conversation list export and status (§78) transcript import (§79) recording import (§80), document folders (§81), Word import (§82), PDF import (§83), Excel import (§84), spreadsheet sums (§85), library answers (§86), memory import (§87), chat corrections (§88), settings by sentence (§89), first-day discovery (§90), local menu guide (§91), reversible session merging (§92) and primary calendar reader, same-day meeting lifetime, separate OAuth service and private-build phone pairing, agenda and meeting selection (§93–97, service undeployed), lens calendar (§98), local daily briefing (§99) timely briefing cards (§100) local timed reminders (§101) and private email fallback (§102–103, undeployed), plus local presentation scripts, manual lens controls, shortcuts, voice following and document answers (§104–108) and lens transliteration (§109), plus the audience questions service, guest page, phone presenter and lens (§110–113, undeployed), pending device acceptance.
Owner option (SPEC §11): ordinary conversations can hide the glasses transcript and independently disable support and minutes, including their AI calls.
Sources: IRIS public site/release log/docs as listed in the inventory; Plan = IRIS tier (F free, P Pro, B beta).

| ID | Feature | IRIS behaviour (summary) | IRIS plan | Phase | Our approach |
|---|---|---|---|---|---|
| I-001 | Visual style | Monochrome green text/lines on black (G2 HUD); "glow green" look; bordered cards/menus. | F/P | P0 | 4-bit green, own visual design; no IRIS assets (§5) |
| I-002 | Listening aperture | Small aperture (shutter) icon in a lens corner while a session listens. Rotates while speech heard, holds still in silence, closes when paused. | F/P | P0 | own aperture bitmap (§5.2), states listening/speech/silent/no-input/paused |
| I-003 | No-input indicator | Aperture becomes solid circle when nothing is coming through; lens shows the reason (e.g. can't hear). Missed questions retried. | F/P | P0 | §5.7 no-input aperture + noAudio status; queued questions retried, A35 |
| I-004 | Cue icon | On cue arrival a cue-type icon replaces the aperture, placed directly before the cue's first word. Icons: Answer=speech bubble w/ lines, Follow-up=?, Explain=i-in-circle, Fact-check=tick-in-circle, Share=lightbulb, Ad… | F/P | P0 | own cue-type icons (§5.2 image 2) before first word |
| I-005 | Cue layout | Line 1: icon + cue text (bright). Line 2 below: dimmer text of the words that triggered it (question asked / claim made). | F/P | P0 | §5.2 cue text + trigger last line |
| I-006 | Quick-action result label | Result shown with the action's name in [brackets] next to the aperture. | F/P | P0 | §5.3 label first token ［ラベル］, A21 |
| I-007 | Agent cue label | Agent replies show robot icon + agent name in brackets; history/agent cues always self-name. | P | P2 |  |
| I-008 | ANSWER label | Answers in Q&A flow carry an "ANSWER" label. | F/P | P0 | §6 history type labels; answer icon on lens |
| I-009 | Legacy text tags (v1) | Older builds used inline tags [ANS] [ASK?] [INFO] [!] [TRY] [SHARE]; cues in upper area, 1–2 lines each; pulsing dot = mic active; optional rolling transcript strip at bottom. | hist. | N/A | superseded by I-004/005 |
| I-010 | Cue queueing | Default "hold the cue you are reading": a new cue waits behind the visible card instead of replacing it mid-read. | F/P | P0 | §5.3 queue max 3 |
| I-011 | Cue history | Scroll down opens history; newest at top; scroll to browse; tap returns to live view. | F/P | P0 | §5.4 SCROLL down history, keep the selected cue on arrival |
| I-012 | Cue width (narrow cue column) | Narrow / Medium / Wide. Narrow = slim centred column (less eye travel); long cues widen just enough to fit. Settings > Glasses and display > Cue width. | P | P0 | §5.2 widths + widen rule |
| I-013 | Transcript & Captions width | Narrow or Medium column (default full width) for live transcript and Captions. | P | P0 | §5.5 字幕の幅 狭い/中/全幅 default 全幅, A32 |
| I-014 | On-lens live transcript | Optional; dimmed so cues stand out; wraps on whole words, scrolls one line at a time (no char-by-char reflow); option for three lines; new line per sentence; cue text kept clear of reading area. | F/P | P0 | §5.2 strip + §5.5 line rules |
| I-015 | Status line | Session lens shows one steady status line. | F/P | P0 | §5.2 status text 2 + §5.8 |
| I-016 | PAUSED screen | Pausing from glasses shows a PAUSED screen; aperture closes. | F/P | P0 | §5.1 Paused screen |
| I-017 | Lens hub ("quad home") | Idle home: time/date/temp (weather icon) top-left; next event + open loops cards top-right; tool menu as bordered list; aperture icon. Screenshot: left menu Presentation, Captions, Record (sub-label = current mode e.g… | P,B | P1 | §38 clock, task count, current mode and bordered cards. §45 weather. §98 NEXT on tools |
| I-018 | Hub navigation | Scroll cycles tools, wraps at both ends; shows current pick + position counter (e.g. "3/8"); tap opens. No standing hint text; a live moment takes the top-right card and shows a verb line for what tap does. | P,B | P1 | §38 wrapping selection, counter and tap. §100 optional contextual cards on text and dashboard tools. |
| I-019 | Hub tiles | Ask, Calendar, To-dos, Terminal, Present(ation), Captions, Recaps, Record; configurable via Settings > The lens and Home > Tiles and order; hub switch "Glasses home screen"/"Hub on the glasses" (on by default with Pro). | P,B | P1 | §38 order and visibility for local tools and translation. §63 Ask. §98 calendar. §106 presentation. Terminal pending |
| I-020 | Hub off | Plain list of tiles; each opens as its own page. | P | P1 | §38 plain tools list |
| I-021 | Lens home variants (history) | Fast text home (default, instant) vs "Dashboard lens home" (drawn cards); "Blank lens when idle" switch; earlier idle 30 s → dark except small "I", tap wakes (timer later removed). | P | P1 | §38 optional text, cards and blank idle. Retain previous mode picker by default for existing users |
| I-022 | Header formats | 12/24 h, date order, °C/°F settings; header shows open to-do count. | P | P1 | §38 clock, date order, open task count. §45 °C/°F with separate age and update failure indicators |
| I-023 | NEXT card | Says "tmrw" or weekday when next event is not today. | P | P1 | §97 phone Today and §98 lens NEXT |
| I-024 | Glyph hints | Hints drawn as glyphs: dot=tap, two dots=double-tap, v / ^ = scroll. Glyph key in Settings > About & help. | F/P | P0 | §5.1 hint glyphs, key in 設定 > about |
| I-025 | Calendar views | Day = line of hours with next event up front; Week = 7 columns; Month = grid. Reopens on last view. (Earlier: agenda today + next 2 weeks grouped by day.) | P | P1 | §97 Today agenda. §98 day, week, month and last view |
| I-026 | To-dos on lens | Ring-scroll list; long item shown in full when selected; multiple Google Tasks lists: lists left, highlighted list's tasks right; "All lists" opens on My Tasks. | P | P1 | §38 local open tasks, scroll and full detail. Remote task lists pending |
| I-027 | Recaps on lens | Pick a session (newest first) then part: summary, key points, action items, cues, transcript. | F/P | P1 | §36 local ring navigation and saved conversation reader |
| I-028 | Read on glasses | Any past session summary paged on lens with ring. | F/P | P1 | §36 local ring navigation and saved conversation reader |
| I-029 | Who/what was just named | One line explaining a named person/company/place/term; people get a photo where available. On by default in work/meeting modes. | P (F w/ search key) | P1 | §42 text and §43 optional Wikimedia photo |
| I-030 | Captions full width | Captions use full lens width by default. | F | P0 | §5.5 default 全幅 |
| I-031 | Script support | CJK, Cantonese, Cyrillic, Greek rendered directly; Arabic, Hebrew, Hindi, Bengali, Urdu, Thai shown transliterated (G2 font limits); accents/Arabic readable. | F/P | split ↓ | ja primary; glyph-coverage test for every fixed string |
| I-031a | ↳ | CJK/Latin/Cyrillic/Greek rendered directly; unsupported glyph → fallback char (P0 policy SPEC §5.3) | | P0 | ja/en first; fallback, no blank glyphs |
| I-031b | ↳ | Transliteration of Arabic/Hebrew/Hindi/Bengali/Urdu/Thai | | P2 | §109 local lens transliteration before wrapping |
| I-032 | Lens formatting of answers | Answers formatted for lens: short lines, essentials only; markdown markers stripped. | F/P | P0 | §5.3 markdown stripped, ≤2 lines |
| I-033 | Translation display | Translation shown under the original speech line; "Hide / Show translation" in glasses menu. | P,B | P1 | §39 per owner override: original + translation on phone, Japanese replaces source in limited lens strip |
| I-034 | Reminder on lens | Timed reminder appears on lens when due if IRIS open; emailed otherwise. | P | P1 | §101–103 device schedule, phone notice and confirmed lens delivery. Private opt-in email after one minute without cancellation. Owner deployment and device acceptance pending. |
| I-035 | Briefing/brief cards | Daily briefing card (tap dismisses); pre-meeting brief 10 min before event; "Follow-up ready" after session. | P | P1 | §99 phone daily card. §100 daily, meeting and saved follow-up cards. §28 requires explicit generation, so the card offers draft preparation. |
| I-036 | Start screen | Shows mode; scroll flips modes, tap starts, double-tap cancels. (v1: "Start [Mode]?" confirm.) | F/P | P0 | §5.1 Start |
| I-037 | First-session hint | First session shows three ways to ask IRIS. | F/P | P0 | §5.1 first-session hint card using built-in 会話 as the example |
| I-038 | Lens write pacing | Lens updates throttled/queued (stability on long sessions, mic coexistence). | impl | P0 | §5.6 writer queue 150 ms |
| I-039 | Idle | Scroll = cycle hub tools (or modes on start screen); swipe on idle lens switches mode; tap = open/select; double-tap = exit app (OS exit confirm). | F/P | P0 | §5.1 Start = idle; DOUBLE_CLICK shutDownPageContainer(1) |
| I-040 | Start listening | One tap on glasses starts listening (from Record/start). | F/P | P0 | §5.4 Start CLICK |
| I-041 | In-session tap | Single tap dismisses visible cue / selects. | F/P | P0 | §5.4 Session CLICK |
| I-042 | In-session scroll up | Opens actions menu: quick actions (incl. "Answer that"), "Prep notes", "Pause session", follow-up draft etc.; one swipe = one item. | F/P | P0 | §5.4 actions menu with mode-defined labels and §28 drafts. 準備メモ item only when a session context exists (owner override 2026-12-14: no manual note; readable calendar context, §6.1 and §97), A34 |
| I-043 | In-session scroll down | Cue history. | F/P | P0 | §5.4 SCROLL down |
| I-044 | Double-tap | Exit / close current page. | F/P | P0 | §5.4 DOUBLE_CLICK back/close; in Session/Captions/Paused → end confirm, A37 |
| I-045 | End session from glasses | "Triple double-tap" (3-step safety flow); Settings toggle. v1 allowed phone-only ending. | F/P | P0 | §5.4 end confirm: double-tap twice (own flow), A37 |
| I-046 | Lens menu | Tap then long-press (hold): cue controls, quick actions, Type, Hide/Show translation. | F/P | split ↓ |  |
| I-046a | ↳ | Lens menu: cue pause/off/quiet, STT retry | | P0 | SPEC §5.4 |
| I-046b | ↳ | Lens menu: Type (ring input) | | P2 | §119 session input |
| I-046c | ↳ | Lens menu: hide/show translation | | P1 | §39 automatic Japanese translation in conversations |
| I-047 | Ask tile flow | Tap → speak; listens ≤20 s, auto-stops ~2 s after speech ends (or tap when done); shows heard text first: tap sends, swipe up redoes; answer on lens; tap asks another; double-tap closes. | P | P1 | §63 microphone, explicit review and one AI answer on the lens |
| I-048 | Terminal flow | Speak command; shows heard command; tap sends (two taps), swipe up redoes; result streamed on lens. | P | P2 |  |
| I-049 | Agent approvals | One-line summary; tap approves; swipe or double-tap refuses; timeout/app closed = refuse; final. | P | P2 |  |
| I-050 | Ring typing | Three letter groups (up A–I, tap J–R, down S–Z), hold and release for predictions, double tap undo, punctuation, spelling and review. Ask, session questions and private session notes, Terminal commands. | P | P2 | §118 idle Ask and §119 session questions and notes. Terminal still pending. |
| I-051 | Calendar gestures | Tap → week, tap → month; tap+hold → choose Day/Week/Month; swipe moves a day; double-tap closes. | P | P1 | §98 lens calendar gestures |
| I-052 | Teleprompter gestures | Ring double tap ends (optional switch disables); option to hide script while paused; scroll peeks then rejoins voice. | P | P2 | §105 manual controls, double tap and hide on pause. §107 temporary peek and voice rejoin. |
| I-053 | Slides | Ring moves slides. | P | P3 |  |
| I-054 | Audience Q&A | Scroll queue; tap marks answered; double-tap closes. | P | P2 | §110–113 private service, scroll pages and questions, tap to answer, confirm closure by double tapping again |
| I-055 | Read on glasses / vault | Swipe turns pages. | F/P | P1 | §36 local ring navigation and saved conversation reader |
| I-056 | Phone session controls | "Pause" beside "End session"; "Lens off"; "Pause cues"; Cues toggle; minimize (two-arrow button hides screen, session keeps running). | F/P | split ↓ |  |
| I-056a | ↳ | Phone: pause, end, pause cues, cues toggle, minimize | | P0 | §11 live session view |
| I-056b | ↳ | Phone: lens off | | P1 | §37 live display control |
| I-057 | Voice steering | Mid-session Ask (typed/spoken): e.g. "only flag numbers", "we switched to Spanish", "pause cues for ten minutes", "speaker 2 is Dana" (live relabel), "fewer", "pause the session". | F/P | P1 | §55 typed directions. §57 typed cue and recording controls. §61 live speaker assignment and renaming. §62 bounded dictation into both fields with explicit confirmation |
| I-058 | Windows hotkey | Ctrl+Enter = "Answer that" from any app. | P | P3 |  |
| I-059 | Captions-only mode | Live transcript with speaker labels; no cues, no AI, no recording, nothing saved. Start from "Captions" tile (phone Home or lens hub). Accessibility never opt-in. | F (all plans) | P0 | §5.1/§5.5 captions-only, §7 never persisted, A1/A13 |
| I-060 | Captions settings path | Settings > The lens and Home > Captions. | F | P0 | §11 設定 > グラス表示 > 字幕 |
| I-061 | Offline captions | Download on-phone model; "Always use offline" option; runs fully on phone. Engine = Vosk (vosk-browser) + onnxruntime-web; model downloaded on demand (not bundled). | F | P2 | §114–116 Whisper Tiny q8 on demand, local compatibility check and always-local speech with explicit input language (vosk-browser stale). Device acceptance pending. |
| I-062 | Auto offline fallback | If cloud STT drops mid-session, switch to on-phone recognition within seconds and back automatically. | F/P | P2 | §117 optional local recognition during cloud recovery, automatically return on open, bounded retries |
| I-063 | Clear after quiet | Off by default; blank captions after 5, 10 or 30 s silence. | F | P0 | setting 字幕を消す off/5/10/30 s, SPEC §5.3, A27 |
| I-064 | Group captions | New line per speaker; Pro can hide own words. | F/P | P0 | §5.5 line per speaker + 自分の発言を隠す, A33 |
| I-065 | Line per sentence | New lens line per sentence (Captions + transcript). | F/P | P0 | §5.5 line per sentence |
| I-066 | Cue types | Answer, Follow-up, Explain, Fact-check, Share (thought), Advice, Recap; plus Agent, quick-action result, who/what named, debate fallacy, language-switch translation. | F/P | split ↓ | P0 types: answer, follow-up, explain, fact-check, share, advice, recap |
| I-066a | ↳ | Cue types answer/follow-up/explain/fact-check/share/advice/recap | | P0 | SPEC §6 |
| I-066b | ↳ | Quick-action result cue | | P0 | labelled, SPEC §5.3 |
| I-066c | ↳ | Agent cue | | P2 | with I-130 |
| I-066d | ↳ | Who/what named cue | | P1 | §42 with I-029/073 |
| I-066e | ↳ | Debate fallacy cue | | P0 | debate mode prompt |
| I-066f | ↳ | Language-switch translation cue | | P1 | §39 automatic Japanese translation in conversations |
| I-067 | Speak-only-when-useful | No output for statements/small talk; factual question from anyone → answer a few seconds after the question finishes (waits for full question). | F/P | P0 | §6 silence rule, A3 |
| I-068 | Question queue | Buffered question detection so questions aren't dropped while answering. | F/P | P0 | §6 question queue |
| I-069 | Cue cadence | Checks for cues every few seconds while listening; paces itself in fast conversation. | F/P | P0 | §6 cadence, one check in flight plus independent §42 follow-up |
| I-070 | Running context | Running account of everything said so far feeds every cue (late "why?" still lands). | F/P | P0 | §6 running summary + buffer, A22 |
| I-071 | Fact-check rule | Only high-confidence false claims; opinions excluded; correction shown with checked words under it. | F/P | P0 | §6 fact-check rule + silence-rule exception; trigger line under correction, A36 |
| I-072 | Live web search | Model decides if lookup needed (any language); sources listed; every answer states checked/unverifiable; backup search source on outage; says when search unavailable. Free: own Tavily key or SearXNG address. | P (F w/ key) | P1 | §40–41 explicit Answer that, decision and fallback, live phone sources, lookup state on answers. §60 typed live Ask |
| I-073 | Who/what named lookup | Per-mode "Fine-tune cues > Look up companies and people": web-lookup unknown named entities → one-line background. | P (F w/ key) | P1 | §42 separate opt-in |
| I-074 | Jargon / time zones | Explains industry terms; correct time-zone/DST conversions; knows today's date. | F/P | P0 | clock context (local date/time, offset, IANA zone) in every request, SPEC §6, A30/A31 |
| I-075 | Silence prompts / openers | After ~30 s quiet suggests question/topic; opener when session starts quiet. Off by default since 1.6.91 (per mode, cue settings). | F/P | P0 | SPEC §6 timer triggers; healthy silence never stops STT (§9, A28) |
| I-076 | Periodic recaps | Recap cues in long sessions (Study); respect pause/off; on re-enable, next recap covers since last. | F/P | P0 | §6 recap timer, A15 |
| I-077 | Chattiness (v1) | Per mode Low / Medium (default) / High. | hist. | N/A | superseded by I-078 |
| I-078 | Cue toggles | Per-mode cue-type selection; modes with all types off make no AI calls. | F/P | P0 | §6 skip when all types off; §7 cue types |
| I-079 | Pause / off / quiet cues | Pause cues (button or voice, timed), Cues off, "Quiet cues" (not shown on lens but saved with session; Settings > The lens & Home). | F/P; quiet=P | P0 | §5.4 cue states, §62 spoken controls, A16 |
| I-080 | Reference docs in cues | Mode files searched by the current question for each cue/Answer that (right passage, not first page). | F/P | P1 | §52–53 mode selection and local passage search for cues and default Answer |
| I-081 | Prep notes in cues | Prep notes/files injected as context. | F/P | P1 | owner override 2026-12-14: no manual prep note; session context derived from the calendar event (§6.1 and §97, automatic hints only); files P1 I-080 |
| I-082 | Answer that | Default quick action: answer from what was just heard; web search only if needed. | F/P | P0 | §6, §41 optional search on the unedited default action |
| I-083 | Mid-session Ask | Full assistant: conversation, memory, documents, web; can act (pause cues, fewer, pause session); can ask about anything earlier even with cues off. | F/P | P1 | §56 live speech questions. §57 pause cues, fewer checks and pause recording. §58 mode document citations. §59 retained personal records. §60 web evidence with verified citations. |
| I-084 | Photo / screenshot mid-session | Photo from Ask during session → answer on glasses; extension "Screenshot/Send this screen" → answer on lens. | P | P2 | §74 phone photo or screenshot during a conversation. Browser extension pending. |
| I-085 | Language-switch cue | Name a language you don't follow; when spoken, IRIS cues what was said in your language unasked. | F/P | P1 | §39 automatic Japanese translation in conversations |
| I-086 | Debate mode | Names logical fallacies, fact-checks confident claims, flags weak arguments on all sides. | F/P | P0 | §7 討論 |
| I-087 | Output language | Transcribes in original language; cues/summaries in chosen language. | F/P | P0 | §6 output language |
| I-088 | Code answers | Code shown as copyable block on phone; lens gets condensed version. | F/P | P1 | §64 copyable phone code and short quick-action explanation on glasses |
| I-089 | Built-in modes | Conversation (meetings/calls: answers, tactful corrections, follow-ups); Listening (one person opening up: gentle follow-ups, quiet otherwise); Study (lectures: define terms, identify names, answer speaker's questions… | F/P | P0 | §7 built-in modes |
| I-090 | Mode fields | Name, description line ("what it is for"), category, cue types, silence prompts, recaps, reference documents (≤5), prep note/files, quick actions, summary template, agent/model for cues, privacy switches, Chesly inbox… | F/P | split ↓ |  |
| I-090a | ↳ | Mode fields: name, purpose, category, cue types, silence prompts, recaps, quick actions, output language, no-save (prep note dropped: owner override 2026-12-14, §6.1) | | P0 | SPEC §7 |
| I-090b | ↳ | Mode field: reference documents | | P1 | §52 up to five local files per saved mode |
| I-090c | ↳ | Mode field: summary template | | P1 | §27 per-mode defaults |
| I-090d | ↳ | Mode field: agent/model for cues | | P2 | with I-130 |
| I-090e | ↳ | Mode field: messages inbox | | P3 | with I-176 |
| I-090f | ↳ | Mode field: memory export auto-save | | P3 | with I-173 |
| I-090g | ↳ | Mode field: privacy switches (keep separate) | | N/A | Superseded by §20, no mode isolation switch for personal memory |
| I-091 | Generate mode | Describe in one sentence → full mode (Settings > Modes > describe > Generate, or via Ask). | P | P1 | §54 Settings → Modes, editable draft before save |
| I-092 | Mode order & grouping | Drag handle reorder; categories group the Home list. | F/P | P0 | §7 reorder and §11 grouped Start sheet. 字幕のみ follows all user categories, before 翻訳 on the glasses (§17.2). |
| I-093 | Mode selection | Before start via ring or phone (tap mode name); idle swipe switches; Home suggests a better mode after a meeting/lecture. | F/P | split ↓ |  |
| I-093a | ↳ | Mode selection before start (glasses Start scroll, phone mode line); idle scroll switches | | P0 | §5.1 Start, §11 Start sheet |
| I-093b | ↳ | Home suggests a better mode after a session | | P1 | §65 local analysis of saved speech and an optional Start sheet preview |
| I-094 | Keep separate (own memory) | Private/closed-context mode: memories, saved voices, sessions never surface elsewhere (other modes, Ask, weekly review); voices only auto-recognised there; memories labelled with "Make global"; optional switch lets He… | P | N/A | §20 supersedes memory isolation. Voice enrollment and recognition scope remain separate under I-149 |
| I-095 | Don't keep this conversation | Per mode: cues as usual, nothing auto-saved; explicitly requested memories/to-dos still saved. | P | P0 | §7 保存しない, §77 explicit tasks and notes, A10 |
| I-096 | Mode = folder | Sessions filed by mode; renaming mode renames folder. | F/P | P1 | §19 group by mode ID with current labels |
| I-097 | Tab structure (current) | Home, Today, Ask, Memory, Conversations (+ Terminal, Present screens). v1.5: Home, Today, Library, Ask, Settings. | F/P | split ↓ |  |
| I-097a | ↳ | Tabs Home / Conversations / Settings | | P0 | §11 tabs |
| I-097b | ↳ | Tabs Today / Ask / Memory | | P1 | §66 independent tabs and source navigation |
| I-097c | ↳ | Terminal / Present screens | | P2 | Partial §104 presentation script screen. Terminal, slides and audience pending. |
| I-098 | Home | IRIS card (one message) + one Start button; slim "Focus" mode line; Add notes or files; quiet row Terminal / Captions / Present; Paused/Interrupted card (Resume, End & process); weekly-review banner; daily briefing; f… | F/P | split ↓ |  |
| I-098a | ↳ | Home: start button, mode line, prep note, paused/interrupted card, update note | | P0 | §11 ホーム + 更新のお知らせ (no prep note: owner override 2026-12-14, §6.1) |
| I-098b | ↳ | Home: weekly review banner, daily briefing | | P2 | §76 weekly banner and §99 daily briefing. |
| I-098c | ↳ | Home: captions shortcut | | P0 | §11 字幕のみ shortcut |
| I-098d | ↳ | Home: terminal/present shortcuts | | P2 | §106 presentation. Terminal pending I-107. |
| I-099 | Pre-start sheet | Small sheet: mode + notes (+ Translate) before recording. | F/P | P0 | §11 Start sheet |
| I-100 | Session screen | Black "lens" look, status line; tabs IRIS (cues) / The room (transcript) / Ask; quick-action chip strip; context panel for typed instructions; no-audio warning + words heard; mic-failure alert naming which mic. | F/P | split ↓ |  |
| I-100a | ↳ | Session screen: lens-look status, cues tab, transcript tab, quick-action chips, no-audio warning, mic failure alert | | P0 | §11 live session view, §5.7 |
| I-100b | ↳ | Session screen: Ask tab, typed context instructions | | P1 | §55 typed directions, §56 live questions |
| I-101 | Session detail | Rename; location in header; Summary (Template, Regenerate); Key points / Action items / Cues as folding sections with counts; Transcript (Tag speakers, Edit speakers, Edit/Save, Clean up); Export; Read on glasses; Sen… | F/P | P1 | §19 rename, §23–25 export and transcript editing. §27 recap and counted sections. §35 local location header. §36 glasses reading. Further detail actions pending |
| I-102 | Speaker sheet | After session asks who was in the room. | F/P | P1 | §25 non-blocking phone prompt after save |
| I-103 | Conversations | Mode chips with counts; custom folders (+ create, pencil rename/delete); Select → batch move; Import a recording (pick mode); Sync all; Export; Folder overview (Update); search; processing dot pulsing → green. | F/P | P1 | §19 mode filters and metadata search, §20.1 body lookup, §22 folders and batch moves. §75 folder overview updates. §78 processing indicators and per-conversation export. §79–80 transcript and recording import. Sync pending |
| I-104 | Memory | Kept & files; Notes vault; People (people pages); What I know about you (by topic, add/edit/remove); category tabs People / Tasks / Events / Places / Ideas with counts + search; Find duplicates; profile "Who you are". | F/P | P1 | §46 people, §47 people/task/place tabs, counts, search and duplicate names. §48 event and idea tags on saved speech. §49 editable self-description, profile topics and notes. §50 retained speech and cue bookmarks. §51 local text files, §58 live references, §81 document folders, §82 Word import, §83 PDF text, §84 Excel. §85 spreadsheet totals, §86 library answers, §87 imported entries |
| I-105 | Today | Daily briefing; "How does my day look" with in-card follow-up; agenda (tap name → person page); to-dos (Today / All to-dos; categories Home, Work, Study, Health, Personal). | P | P1 | §26 Today and All tasks with five categories. §97 agenda and §99 local briefing with in-card questions. No attendee navigation under §13a (names for §6.1 only). |
| I-106 | Ask IRIS | Text box, mic, voice-mode button, photo, clock (history by day), plus (new chat); IRIS/agent switch; attach a session; sources under answers; markdown rendered. | F/P (history, photo=P) | P1 | §67 typed general chat, new chat, §64 code copy. §68 local history by day. §69 formatted answers. §70 session attachments with cited answers. §71 mic input. §72 voice mode. §73 photo questions. Pending agent selection. |
| I-107 | Terminal | One-tap + saved command buttons; reachability light. | P | P2 |  |
| I-108 | Present | Slides, Teleprompter (Load latest script), Q&A. | P | P2 | Partial §104–106 latest script, manual lens display and shortcuts. Slides and Q&A pending. |
| I-109 | Settings panels (current) | Modes (Quick actions, Add action, Fine-tune cues, summary template); Presentation; You (Voice ID, Import and smart merge); Listening & language (mic source, Heads-up display off, Translate, Session audio recordings, l… | F/P | split ↓ |  |
| I-109a | ↳ | Settings: AI, STT, modes, lens display, cost caps, appearance, data delete, debug log, about, mic source | | P0 | SPEC §11 |
| I-109b | ↳ | Settings: translate, connections (calendar/search) | | P1 | §39 translation settings, §40 web search, §96 calendar connection for configured builds |
| I-109c | ↳ | Settings: presentation, voice ID, recordings | | P2 | §104–105 Settings → 発表 and lens options. Voice ID and recordings pending I-149/142b. |
| I-109d | ↳ | Settings: backup, integrations | | P3 | with I-143b/170+ |
| I-110 | Settings by sentence | Free-text box at top of Settings: describe the change, IRIS applies it. | F/P | P2 | §89 text → reviewed changes to appearance, captions, cues and idle screen. Keep permissions, costs and service changes in their dedicated controls to preserve consent and lifecycle guards |
| I-111 | Connections list | Each service one row: icon + chip connected / off / needs key; details on tap. | F/P | P0 | §11 provider rows with chips |
| I-112 | Appearance | Light / Dark / Auto. | F/P | P0 | §11 外観 |
| I-113 | IRIS Pro panel | Licence key with Copy; Enter a licence key → Activate; "Lost your key? Email it to me"; Manage subscription → Cancel; "Have a promo code"; Basic vs Pro table; IRIS+Navigaze bundle. | — | N/A | commercial licence; not applicable |
| I-114 | Onboarding | Branching: Pro vs bring-your-own keys; IRIS introduces herself; Discover tour ("what can I do for you", six choices); trial-day tips + recap. | F/P | P0 | §11 own-key setup, §90 six optional guides, local tips and setup recap on the first day. Commercial trial and Pro branch N/A |
| I-115 | Built-in manual | Ask IRIS about any setting/screen → exact menu path (phone, glasses, Hey Even). | F/P | P2 | Partial. §91 local Japanese path index on phone and glasses. Hey Even pending I-188. |
| I-116 | Test IRIS | Settings > Help & support > Test IRIS: real round-trip health check naming failures + fixes. | F/P | P0 | 動作チェック end-to-end stages, SPEC §8, A26, DEVICE_TEST 2–2a |
| I-117 | Diagnostics | Anonymous diagnostics switch (on by default outside EEA/UK/CH); debug log view/send. | F/P | P0 | local debug log only; no telemetry (§11 デバッグログ) |
| I-118 | Storage warning | Warns when phone too full to save. | F/P | P1 | §21 warns on estimated app quota. Device free space may differ. |
| I-119 | Dashboard widget | Next event, to-dos, recap widget. | P | P3 |  |
| I-120 | Pro managed stack | STT: Soniox (live audio). LLM: OpenAI + Anthropic (cues, Ask, summaries, search text, session review). Voice mode live audio: OpenAI. TTS: ElevenLabs. Request classification: TypeSafe. Weather: Open-Meteo. Email: Rese… | P | N/A | replaced by BYO keys (R3/R4) |
| I-121 | Own keys: direct path | Own STT/AI keys used phone → provider directly; keys stored on phone, excluded from backup. | F | P0 | core: keys on phone, direct to provider (R6, §8) |
| I-122 | Own AI engines (v1 docs) | Settings > AI engine: Claude Haiku 4.5 (needs Cloudflare Worker relay), GPT-4o (direct), Gemini 2.5 Flash, Groq Llama 3.3 70B, Custom (OpenAI-compatible). Switching keeps other keys saved. Also Vertex AI provider (RL1… | F | P0 | any OpenAI-compatible endpoint in whitelist; per-provider key records, switching keeps keys (SPEC §8, A23) |
| I-123 | Custom engine fields | Base URL (e.g. http://LAN-IP:11434/v1), Model name, API key (blank for local). Needs single-JSON output; 7B+ local models recommended (Llama 3.1 8B, Qwen 2.5 7B, Mistral 7B, Phi-4). Same Wi-Fi for LAN. | F | split ↓ |  |
| I-123a | ↳ | Custom engine: base URL + model + optional key on a whitelisted HTTPS origin | | P0 | §8 その他 record, keyless allowed |
| I-123b | ↳ | HTTP/LAN local server (e.g. Ollama on LAN) | | P2 | needs Even whitelist http/LAN support (Q4) |
| I-124 | Own STT providers (v1 docs) | Deepgram (default, WebSocket; tuned endpointing/utterance_end), Soniox, OpenAI Realtime, Gemini; plus Self-hosted STT. | F | split ↓ | P0 Deepgram; Soniox (§44) P1; others P2 |
| I-124a | ↳ | STT Deepgram | | P0 | §3, §9 |
| I-124b | ↳ | STT Soniox | | P1 | §44 @soniox/client (official successor to deprecated web SDK) |
| I-124c | ↳ | STT OpenAI Realtime / Gemini / self-hosted | | P2 |  |
| I-125 | Self-hosted STT protocol | Requests carry session ID + live/replay marker; returned text may contain speaker tags [S0]/[S1] or names, [TV] (broadcast audio), [SFX: …] (non-speech) — kept as context, never treated as user speech/to-dos. | F | P2 |  |
| I-126 | Language settings | "Auto" or pinned language; set which languages you speak (Auto avoids look-alikes); two languages in one session; 16 languages locked precisely; most major languages. | F/P | split ↓ |  |
| I-126a | ↳ | STT language: pinned or auto (two languages in one session) | | P0 | §11 音声認識 language; Deepgram multi |
| I-126b | ↳ | Spoken-languages list, 16 locked languages precisely | | P1 | §44 Soniox spoken list and strict hints across supported languages. Exact 16-language set unverified. Strict hints cannot guarantee the detected language. |
| I-127 | Pro + own keys | Pro may still use own keys; included engines listed first in pickers and act as fallback. | P | N/A | no managed engines |
| I-128 | Search keys | Tavily key or SearXNG address (Settings). | F | P1 | §40 Tavily and private-build SearXNG, separate usage |
| I-129 | Your agent (Pro) | Settings > Connections > Your agent. Options: Hermes (tunnel URL + API_SERVER_KEY; default port 8642), OpenClaw (gateway URL, Gateway token, optional Agent ID; port 18789), Other model (Base URL, `/v1` optional, API k… | P | P2 | §120 configuration and model list test. Private builds for dedicated servers. Lens test pending. |
| I-130 | Agent per mode/surface | Multiple agents, default + per-mode; "Cues from your model/agent" per mode (every few seconds); quick actions answered by agent; replies >12 s dropped → IRIS answers; agent unreachable → IRIS. Ask tab + lens Ask send … | P | P2 | §120 multiple connections and default. Routing pending. |
| I-131 | Agent extras | Ask tab IRIS/agent switch (glasses Ask follows); Hermes threads (named, resumable, visible in `hermes sessions list`); record-until-tap-done; live-session agent button; "Auto-send sessions to agent memory" (not for pl… | P | P2 |  |
| I-132 | Agent errors | "Could not reach that URL", "The agent rejected the API key", "The agent answered 404", "Add the model name to finish connecting", "command not found". | P | P2 | §120 connection check and missing model errors. Command errors pending. |
| I-133 | Teleprompter script API | PUT https://iris.eveniris.com/agent/script, header x-license-key, body text/markdown; `#` lines = sections; replace on resend; 60 000 char limit (refuse, no truncate); GET/DELETE. | P | P3 | needs own backend (decision D2) |
| I-134 | Start | Phone Start, glasses tap (Record), voice prep option (speak notes then tap); no account needed. | F/P | split ↓ |  |
| I-134a | ↳ | Start from phone or glasses tap, no account | | P0 | §11 Start sheet, §5.4 |
| I-134b | ↳ | Voice prep (speak notes then tap) | | P1 | Owner override Q16 (§6.1). No manual prep, including voice notes. Only the selected calendar event can supply meeting context. |
| I-135 | Mic source | Glasses / Phone toggle; hands-free Ask/Terminal/glasses-started sessions force glasses mic; mic warm-up/retry. | F/P | P0 | §10 mic source + native page prerequisite for glasses + warm-up retry, A18, DEVICE_TEST 8d–8i |
| I-136 | Lens off / phone recorder | Lens off per session or "Heads-up display off" default; keeps listening via phone mic; option to keep recording on phone mic when leaving lens display. | F/P | P1 | §37 phone mic, blank app page. Host exit still stops capture. |
| I-137 | Background running | Continues with phone screen off/in pocket. | F/P | split ↓ |  |
| I-137a | ↳ | Keep listening with screen off / phone pocketed | | P0 (verify) | do not stop on background; device test A12; if Even Hub suspends WebView, document limitation + resume-only fallback |
| I-138 | Pause / resume | Pause (phone or glasses) → Home shows Paused (Resume / End & process); survives app close; one continuous transcript/recording. All plans. | F/P | P0 | §10 pause persisted + Paused card; a paused session is offered at every app start regardless of age (owner 2026-12-14), A9, A39 |
| I-139 | Interrupted recovery | Restart mid-session → tap start within 15 min to continue same session; Home offers Resume. | F/P | P0 | §10 checkpoints + 60 s heartbeat + restore 15 min (sessions lost while recording), A17 |
| I-140 | End | Phone End session or glasses gesture; glasses display closing auto-ends and saves; one meeting = one session (dedup guard); empty sessions skip processing. | F/P | P0 | finalize once on End / exit / SYSTEM_EXIT_EVENT; empty sessions dropped (SPEC §10, A24) |
| I-141 | Post-processing | Background: transcript cleanup (fillers, garbled terms), title, summary + key points + action items, memory suggestions; auto-retry; "Writing it up" state; Pro re-checks speakers (3+ speakers). | F/P | P1 | §30 manual cleanup and §34 detached processing, evidence-backed drafts, retry before dispatch and role checks on a roster of 3+. No guest identity inference from audio or text. |
| I-142 | What is saved | Transcript, cues, summary, prep, location; audio NOT saved unless Session audio recordings on (Pro, cloud, saved progressively while talking; disabled where consent law forbids). | F/P | split ↓ |  |
| I-142a | ↳ | Saved: transcript, cues, mode, timestamps (local) | | P0 | §10 checkpoints, A10 |
| I-142b | ↳ | Optional audio recording | | P2 | consent notice |
| I-142c | ↳ | Location | | P1 | §35 opt-in approximate location and editable label on the phone. Host permission pending device test |
| I-143 | Storage locations | Phone: sessions, transcripts, summaries, memories, modes, to-dos, chats, voiceprints. Cloud backup (Pro, default on): sessions, memories, modes, to-dos, settings; excludes keys & voiceprints; expires 2 y; "Recover mis… | F/P | split ↓ | local only (Dexie/IndexedDB); cloud backup P3 needs backend |
| I-143a | ↳ | Local storage on phone (Dexie) | | P0 | §3 dexie, §10 |
| I-143b | ↳ | Cloud backup | | P3 | needs backend (D2) |
| I-144 | Private mode | One switch in Privacy & legal: off cloud backup (deletes copy), 48-h question log, diagnostics, recordings. | F/P | P1 | §32 Local no-save override, §68 chat saving disabled and diagnostics off. No cloud backup or recording archive. |
| I-145 | Retention | Ask/Hey Even Q&A 48 h; session review 30 d; Q&A event data 12 h; unnamed-speaker profiles 30 d; web sign-in 30 d. | P | P1 | §31 local retention with cancellable grace. §68 opt-in phone chat history expires after 48 hours. Other questions ephemeral, no server or voice profiles. |
| I-146 | Delete my IRIS data | One place in Settings > Privacy & data. | F/P | P0 | §11 データ削除, including stopped translation, self-check and local log |
| I-147 | Session cost | Per-session cost figure shown (BYO). | F | P0 | §11, §12 show AI call count and cost when available. Reported tokens × per-model rates. Show a labeled subtotal and missing count for partial coverage, 確認できません if none. |
| I-148 | Session merging | Merge sessions; session search. | F/P | P2 | Implemented §92. Reversible groups, chronological transcript, search and text export. Device acceptance pending. |
| I-149 | Voice ID | Record 90 s of yourself (quiet place, checked before saving); others 15 s each with permission (confirm each time). Settings > You > Voice ID. Voiceprints on phone only. | F/P | P2 | Define recognition scope with enrollment consent, independent of §20 |
| I-150 | Wearer gate | Real-time wearer voice match (needs real match, not loudness). | F/P | P0 | Even SDK speakerRole self/other (§5.5) |
| I-151 | Recognition behaviour | Listens longer before naming, self-corrects; correcting a name teaches voice ("Remember voice"); swap speakers via session chat; tag speakers on past sessions (Speaker 1/2…) → summary rewritten. | F/P | P1 | §25 manual assignments and swaps. §29 local swap in session chat. §61 live assignments. Recognition and summary rewrite pending. |
| I-152 | Transcript turns | One line per speaker turn; paragraphs for long transcripts; call participants separated. | F/P | P0 | §11 session detail turns |
| I-153 | Summary templates | Free 2; Pro 19 + custom ("Create with IRIS" by description); categories (meetings, learning, calls, interviews, personal); template per mode; persistent style preference. | F/P | P1 | §27 21 templates, custom design and per-mode style |
| I-154 | Export | Plain text (F); PDF/Word (P: titled first page, jump-to sections, key points, action items, named transcript); optional "AI cues in exports" (off); accuracy disclaimer. | F/P | P1 | §23–24 text, PDF, DOCX, optional cues and accuracy notice. §25 named transcript. |
| I-155 | Follow-up draft | Actions > "Draft a follow-up message"; Copy / Open in email; never sends. | F/P | P1 | §28 live and saved drafts with copy, mail handoff from saved detail when idle, device verification pending |
| I-156 | Session chat | Ask about session, request corrections → Apply. | F/P | P1 | §29 grounded questions and follow-ups, preview and apply text edits or speaker swaps |
| I-157 | Ask across history | Ask tab searches all past sessions (e.g. "what did I promise Dana?"). | F/P | P1 | §20.1 local lookup and cited speech answers within 会話. §33 expanded questions for paraphrases and implicit commitments, including adjacent replies. A match is not guaranteed. |
| I-158 | Memory suggestions | Post-session proposals; dedup/merge with known people/places; edit before save; skipped kept as "Previously skipped". | F/P | P1 | §20 includes all saved records without approval. Search only on submission (§20.1). Keep dedup and corrections |
| I-159 | People pages | Facts, conversations, open commitments, last spoken. | F/P | P1 | §46 explicit identity links, attributed evidence, shared open items without inferred ownership, last speech and conversation links |
| I-160 | Weekly review | Themes, open action items, what slipped; banner on Home. | F/P | P2 | §76 rolling seven local dates, cited themes, open actions and overdue tasks. |
| I-161 | Folder overview | One synthesis per folder; Update. | P | P2 | §75 cited synthesis and explicit update for custom folders. |
| I-162 | Action items | Done / Dismiss / Reopen / Restore; survive regeneration; Add to To-dos. | P | P1 | §26 saved todo minutes retain state and link to one local task. Regeneration must preserve original rows. |
| I-163 | To-dos & briefings | Voice to-do list (5 categories, urgency, due dates); to-dos spotted in sessions; "How does my day look" (calendar + to-dos, free windows, clashes); daily briefing first open; pre-meeting brief (phone ≤3 h, glasses 10 … | P | P1 | §26 local categories, urgency, due dates and promotion of suggested tasks. §77 task dictation. §97 calendar and §99 daily briefing. §100 pre-meeting cards on phone and glasses. |
| I-164 | Correct memory by chat | "Sarah's sister is Amy" → memory updated + confirmation (phone/glasses). | P | P2 | §88 local note update after explicit review in phone chat or the glasses question tool |
| I-165 | Bulk memory import | CSV/Markdown → People/Tasks/Events/Places/Ideas ("Import and smart merge"). | F/P | P2 | §87 reviewed local import with duplicate matching, selective merge and separate additions |
| I-166 | Your files | PDF, Word, Excel, CSV, Markdown, text, pasted text; folders; thousands; exact spreadsheet sums; answers cite doc + section, say when absent. | P | P2 | §51 local text, Markdown, CSV source and paste. §58 live mode document citations. §81 independent folders and batch moves. §82 Word (.docx), §83 PDF text and §84 Excel (.xlsx). §85 exact range totals. §86 local passage selection, verified answers with document and section citations, missing evidence notice |
| I-167 | Import recording | Voice memo / recorder audio / transcript → session (pick mode). | P | P2 | §79–80 review text or transcribe a local recording with explicit permission and mode selection. Device verification pending |
| I-168 | Edit transcript | Transcript > Edit > Save; Clean up. | P | P1 | §25, §30 edit, save, restore, review filler and terminology changes across pages. |
| I-169 | Calendar | .ics read-only link (Google/iCloud/Outlook) via IRIS server; CalDAV; Outlook/M365 sign-in (read-only); events added by Hey Even as card with "Add to calendar". | P | split ↓ |  |
| I-169a | ↳ | Google Calendar read-only (owner primary calendar only) | | P1 | Partial §93–97. Primary events reader, §6.1 prompt restrictions, same-day session snapshot, OAuth Worker and phone pairing. Today agenda and in-memory cache connected. §98 lens calendar. Deployment and device verification pending (§13a) |
| I-169b | ↳ | .ics link / CalDAV / Outlook-M365 calendars | | N/A | owner chose Google Calendar only (2026-12-14) |
| I-169c | ↳ | Add event from voice agent card | | P2 | with I-130; needs write scope → separate owner decision |
| I-170 | Google Drive | One Google Doc per session (headings, bullets, checkbox action items); updates same doc; drive.file scope. | F | P3 |  |
| I-171 | OneDrive | Word file per session in IRIS Apps folder. | P | P3 |  |
| I-172 | Obsidian | Note per session (auto); 4 methods: Local REST API, GitHub, WebDAV, local; vault browse on lens; pin note as cue context; "Sync vault now" into Your files. | P | P3 |  |
| I-173 | Hindsight | API key + bank name; write-only; auto-save per chosen modes or manual. | P | P3 |  |
| I-174 | Google Tasks / Todoist / CalDAV tasks | Two-way sync (complete/edit/delete both ways); list choice. | P | P3 |  |
| I-175 | Raindrop / Karakeep | Read-only bookmark search as Ask context, cites link. Raindrop free (test token); Karakeep Pro (API key + https address). | F / P | P3 |  |
| I-176 | Chesly | Messages & email: ask, promises→to-dos, briefs, morning digest (each off by default), voice reply after yes; Full access key; inbox per mode. | P | P3 |  |
| I-177 | Home Assistant | Long-lived token + server address; lights/plugs/blinds/fans/speakers/thermostat; locks/alarms/garage/scripts ask first; per-device enable. | P | P3 |  |
| I-178 | Tesla via Tessie | Access token; charge/range/lock read; climate/lock/charge commands; unlock/start needs phone confirm. | P | P3 |  |
| I-179 | ChatGPT / Claude | Import/sync chats via browser extension; use IRIS from ChatGPT/Claude connectors. | P | P3 |  |
| I-180 | Notion | Import pages/databases (read-only, daily refresh) via web. | P | P3 |  |
| I-181 | Browser extension | Chrome/Edge; captures any tab audio (Meet/Zoom/Teams web, lectures) as the remote speaker into the glasses session; side panel; Connect via emailed link ("Connect this browser"); legacy 6-char pairing. | P | P3 |  |
| I-182 | Send this screen | Extension button sends screenshot → answer on lens. | P | P3 |  |
| I-183 | IRIS on the web | eveniris.com/web: Live mode (share tab + optional mic, cues on page), Ask, Sessions, People, Preps, Teleprompter panel, import; needs Cloud backup. | P | P3 |  |
| I-184 | Windows app | IRIS Live Cues: mic + system audio, any app; small window beside call; Glance mode (always-on-top see-through strip, adjustable transparency); "Private to you" (excluded from screen share); actions Answer that / Catch… | P | P3 |  |
| I-185 | iPhone photo shortcut | Shortcut posts photo → answer on lens. | P | P3 |  |
| I-186 | Presenter extension | Google Slides/Canva/PowerPoint web; notes, counter, timer on lens; pair with short code. | P | P3 |  |
| I-187 | IRIS speaks | Ask aloud → spoken answer (glasses or phone voice mode); interrupt by talking over; morning greeting once daily; otherwise only when addressed. | P,B | P2 |  §72 phone voice mode, local speech, sound interruption and daily morning greeting. |
| I-188 | Hey Even agent | Even app Settings > Even AI > Agent Configuration > Add Agent "IRIS", URL https://iris.eveniris.com/agent, token = licence key; select IRIS. Captures to-dos, notes, timed reminders (emailed), calendar events; memory &… | P,B | P3 | needs public HTTPS endpoint → backend |
| I-189 | Teleprompter (voice-following) | Script follows voice; holds place on interruption, marks position, cues answer (own docs first); transcript saved; Focus mode; upload .txt/.md/.docx/.pdf; non-Latin scripts. | P | P2 | §104 local text, Markdown, Word and PDF scripts. §105 manual lens controls. §107 voice following, focus, transcript and explicit alignment. §108 document answers during interruptions. §109 original speech alignment with transliterated rows. |
| I-190 | Audience Q&A | Settings > Presentation > Q&A > Start; guests at eveniris.com/join (6-char code / QR), ask (optional name), vote; top-voted on lens; close questions; data deleted 12 h after. | P | P2 | §110–113 private Worker and own guest page, phone and lens. Deployment and device checks pending |
| I-191 | Free | 3 full sessions (no keys), then own keys; captions free forever. | F | N/A | commercial; not applicable |
| I-192 | Pro | $14.99/mo or $149.99/yr; 3-day trial; student/teacher 10% off monthly; PayPal; licence key. | P | N/A | commercial |
| I-193 | Pro Max | $29.99/mo; double cost ceiling; "Ambient" day-long listening. | — | N/A | commercial |
| I-194 | Fair use | Monthly cost ceiling (amount unpublished); emails before/at limit; AI pauses until 1st; capture/transcription keep working. | P | P0 | §6 caps + daily cap (R7), A11 |
| I-195 | Bundle | IRIS Pro + Navigaze Pro (monthly). | P | N/A | commercial |

Counts: N/A 12, P0 84, P0 (verify) 1, P1 66, P2 41, P3 26

## Delivery plan after 0.3.0

Each ID below omits the I- prefix and has one primary workstream. These are scope rows, not remaining feature counts. Some have partial implementations (e.g. I-109b in §39) or owner overrides. A workstream may require several independent PRs. Specify each increment in SPEC and get owner approval before coding. Continue independent local work while external decisions are pending. Run device acceptance once P1–P3 are complete.

| Phase | Workstream | IDs | Sequence and dependencies |
|---|---|---|---|
| P1 | Saved conversations | 101 103 096 118 | Start with local title, search and mode filters (§19). Group by current mode (I-096). Then text body search, folders, batch moves and low-storage warnings. Track remaining detail actions with the features below. |
| P1 | Live language and explanations | 029 033 046c 066d 066f 073 085 109b | Reuse §16 translation inside regular sessions. Keep Japanese unchanged, show the original and translation on the phone, Japanese on the lens. Short explanations, no suggested questions. External lookup requires opt-in. |
| P1 | Transcript and recap | 102 141 151 153 090c 154 155 162 168 142c | Speaker corrections, text edits, templates, action state, exports and drafts. Preserve originals. Define regeneration costs before enabling it. Own the location header here (I-142c, requires consent). |
| P1 | Privacy and memory | 104 144 145 158 159 | Use all retained records across modes without review prompts (§20). Apply deletion and retention before retrieval and invalidate stale results. |
| P1 | Questions and preparation | 047 057 080 081 083 088 090b 091 093b 097b 100b 106 134b 156 157 | Session and history questions, references, modes and voice controls. Respect §6.1 and memory boundaries. |
| P1 | Glasses home and reading | 017 018 019 020 021 022 023 027 028 055 056b 136 | Local navigation and reading first. Use only available data for cards. Review microphone behavior separately. |
| P1 | Daily planning | 025 026 034 035 051 105 163 169a | Local tasks first. Calendar requires §13a and a separate backend decision. External task sync belongs to P3. |
| P1 | Optional providers | 072 124b 126b 128 | Search and speech providers require origin, key and budget review before integration. |
| P2 | Local review and files | 098b 115 148 160 161 164 165 166 167 | Extend P1 retention, import validation and deletion to files and reviews. |
| P2 | Input and recognition | 031b 046b 050 061 062 084 124c 125 142b 149 | Check device and provider support first. Recording and speaker enrollment require explicit consent. |
| P2 | Agent and approvals | 007 048 049 066c 090d 097c 098d 107 110 123b 129 130 131 132 169c 187 | Keep actions behind approvals. Calendar writes remain excluded under §13a. No LAN assumptions. |
| P2 | Presentation | 052 054 108 109c 189 190 | Local script and controls first. Audience input depends on backend approval. |
| P3 | Desktop and browser | 053 058 119 133 181 182 183 184 185 186 | Confirm platform and SDK support before implementing each companion. |
| P3 | Data integrations | 090e 090f 109d 143b 170 171 172 173 174 175 176 179 180 | Decide each destination, permissions, deletion and synchronization conflicts independently. |
| P3 | External controls | 177 178 188 | Require explicit device and action policies before connecting services. |
