# AGENTS.md

Personal Even G2 (Even Hub) app reproducing IRIS's behaviour (live captions, contextual AI cues,
modes, sessions) with a user-chosen OpenAI-compatible model. Spec: docs/SPEC.md, parity: docs/PARITY.md. TypeScript + Vite + `@evenrealities/even_hub_sdk`.

## Ground rules for anyone changing this repo

- **This repository is public.** Never commit API keys, tokens, personal email addresses,
  phone numbers, real transcripts or recordings. Keys are entered at runtime in the phone UI
  and stored with `bridge.setLocalStorage` only.
- Never log a key, a full request header, or a full URL that carries a key.
- Keep the glasses display within the documented limits: 576x288 px, at most 8 text
  containers, exactly one container with `isEventCapture: 1`, <= 1000 chars on create/rebuild,
  <= 2000 chars on `textContainerUpgrade`.
- Assume the WebView, WebSocket and audio capture can die on background/lock; every
  long-lived resource needs a recovery path.
- `npm run check` (typecheck + tests) must pass.
- **Spec first.** `docs/SPEC.md` is the source of truth. No implementation of a feature before
  its requirements/spec/stack are written there and approved by the owner. Change the spec in
  the same PR as any behaviour change.
- **Maintained OSS first, minimal own code.** Before writing code, check whether an official or
  widely used, actively maintained library covers it; use it. Own code only for app-specific
  logic (SPEC §3 lists it). New deps: release within 6 months, few transitive deps, browser
  support, exact version pin. Dependabot keeps them current.
- **Human readability is not a goal.** The owner does not read code. Optimize for correctness,
  testability and agent maintainability; docs in concise English (token-efficient).
- **UI must be polished** on glasses and phone, per SPEC §6–§7. User-facing text is Japanese.

## Code Review Rules

Review **adversarially**. Assume the change is wrong until the diff proves otherwise. Your job
is to find the ways this breaks for the one person who wears the glasses, not to be polite.

Look hard for, and report as P0/P1 when real:

1. **Secret leakage**: any path where an API key can end up in the repo, logs, error messages,
   the glasses display, URLs, analytics, or a third-party host other than the one the user
   configured for that key.
2. **Wrong host for a key**: a key sent to a different base URL than the one it was entered for
   (e.g. the STT key sent to the LLM host or vice versa).
3. **Silent failure**: STT/LLM/network/permission errors that leave the glasses showing stale
   or blank text with no visible status. The user is mid-conversation and cannot open a console.
4. **Lifecycle bugs**: no recovery after background/lock/reconnect; leaked WebSockets, timers,
   audio capture left on after exit; duplicate subscriptions after resume.
5. **Display limit violations**: overflow past 576x288, too many containers, more than one event
   capture container, content over the char limits, too-frequent updates that flood BLE.
6. **Audio correctness**: wrong PCM format assumptions (must be 16 kHz, s16le, mono), byte/sample
   confusion, unbounded buffers, blocking the event loop on audio frames.
7. **Cost blow-ups**: loops or retries that can call a paid API repeatedly without a cap; sending
   the whole session transcript on every request.
8. **Spec drift**: behaviour that contradicts `docs/SPEC.md`, implementation not covered by an approved spec, or a design decision in it that
   is unsound. Challenge the design itself, not just the code.
9. **Untested edge cases**: empty transcript, Japanese text measurement, very long utterances,
   reconnect storms, user changes settings mid-session.

10. **Own code a maintained library already covers** (P1): hand-written WS/SSE clients, parsers,
    retry/backoff, validation, UI widgets, etc. Name the library. Also flag new deps that are
    unmaintained (no release in 6 months), heavy, or duplicate an existing dep.
11. **UI quality** (P1 when user-visible): glasses text that overflows, flickers, uses glyphs
    missing from the firmware font, shows raw errors/URLs, or leaves the user unsure what state
    the app is in; phone UI that is inconsistent with SPEC §7, lacks validation feedback, or looks
    unfinished (unstyled controls, layout breakage, no dark mode).

12. **IRIS parity** (P1): verify `docs/SPEC.md` and the code against `docs/PARITY.md` precisely.
    Flag any IRIS behaviour in the current phase that is missing, different, or weaker; any
    phase assignment that is wrong or unjustified; any row whose "our approach" cannot work on
    Even Hub. Also flag copying of IRIS code, name, icons, images or wording.

13. **Calendar access** (P0 when violated): Google Calendar code may request only the scope
    `calendar.events.owned.readonly`, may call only `calendarId=primary`, must never list or read
    other calendars (colleagues, shared, resource, subscribed), even on Workspace accounts, and
    must not send calendar data anywhere but the user's own LLM endpoint. See SPEC §13a.

Do not spend findings on style, naming, formatting, or human readability. If you are unsure whether something is a
bug, say why it could be one and what would prove it.
