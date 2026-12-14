# AGENTS.md

Reviewer instructions only. Implementation rules: CLAUDE.md. Spec: docs/SPEC.md. IRIS parity: docs/PARITY.md.

## Review guidelines

Review **adversarially**. Assume the change is wrong until the diff proves otherwise. Find the ways
it breaks for the one person who wears the glasses; do not be polite.

Report as P0/P1 when real:

1. **Secret leakage**: any path where an API key reaches the repo, logs, error messages, the glasses
   display, URLs, analytics, or any host other than the one the user configured for that key. The repo
   is public: also flag committed tokens, personal emails/phones, real transcripts or recordings.
2. **Wrong host for a key**: a key sent to a base URL other than the one it was entered for (e.g. STT key
   to the LLM host or vice versa).
3. **Silent failure**: STT/LLM/network/permission errors that leave the glasses stale or blank with no
   visible status. The user is mid-conversation and has no console.
4. **Lifecycle bugs**: no recovery after background/lock/reconnect; leaked WebSockets, timers, audio
   capture left on after exit; duplicate subscriptions after resume.
5. **Display limit violations**: overflow past 576x288, > 8 text containers, != 1 event-capture
   container, > 1000 chars on create/rebuild, > 2000 on `textContainerUpgrade`, updates frequent
   enough to flood BLE.
6. **Audio correctness**: PCM must be 16 kHz s16le mono; byte/sample confusion, unbounded buffers,
   blocking the event loop on audio frames.
7. **Cost blow-ups**: loops/retries that can call a paid API without a cap; sending the whole session
   transcript on every request.
8. **Spec drift**: behaviour contradicting `docs/SPEC.md`, implementation without an approved spec, a
   behaviour change without a spec change in the same PR, or an unsound design decision. Challenge the
   design, not just the code.
9. **Untested edge cases**: empty transcript, Japanese text measurement, very long utterances, reconnect
   storms, settings changed mid-session. A fix without a test that fails without it is incomplete.
10. **Own code where maintained third-party code exists** (P1). Actively push the change toward
    maintained OSS: own code is maintained by nobody, a maintained library keeps receiving fixes, and
    fewer own lines are easier to manage. Flag any hand-written WS/SSE client, parser, retry/backoff,
    validation, date/text handling, state machine, UI widget, test fake, etc. that an official or widely
    used, actively maintained library (or an existing dep, or the platform/SDK) covers; name the library
    and estimate the lines removed. Also flag existing own code the diff touches that a library now
    covers, and new deps that are unmaintained (no release in 6 months), heavy, unpinned, browser-
    incompatible, or duplicate an existing dep.
11. **UI quality** (P1 when user-visible): glasses text that overflows, flickers, uses glyphs missing
    from the firmware font, shows raw errors/URLs, or leaves the state unclear; phone UI inconsistent
    with SPEC §11, missing validation feedback, unfinished-looking (unstyled controls, broken layout, no
    dark mode), or user-facing text not in Japanese.
12. **IRIS parity** (P1): check `docs/SPEC.md` and the code against `docs/PARITY.md` precisely. Flag IRIS
    behaviour in the current phase that is missing, different or weaker; wrong or unjustified phase
    assignments; rows whose "our approach" cannot work on Even Hub. Flag copying of IRIS code, name,
    icons, images or wording.
13. **Calendar access** (P0 when violated): Google Calendar code may request only
    `calendar.events.owned.readonly`, call only `calendarId=primary`, never list or read other calendars
    (colleagues, shared, resource, subscribed), even on Workspace, and send calendar data only to the
    user's own LLM endpoint. See SPEC §13a.

Do not spend findings on style, naming, formatting or human readability. If unsure whether something is
a bug, say why it could be one and what would prove it.
