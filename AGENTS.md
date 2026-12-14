# AGENTS.md

Personal Even G2 (Even Hub) app: Japanese live captions + AI answers with a user-chosen
OpenAI-compatible model. TypeScript + Vite + `@evenrealities/even_hub_sdk`.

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
8. **Spec drift**: behaviour that contradicts `docs/DESIGN.md`, or a design decision in it that
   is unsound. Challenge the design itself, not just the code.
9. **Untested edge cases**: empty transcript, Japanese text measurement, very long utterances,
   reconnect storms, user changes settings mid-session.

Do not spend findings on style, naming, or formatting. If you are unsure whether something is a
bug, say why it could be one and what would prove it.
