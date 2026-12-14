/**
 * Startup and wiring.
 *
 * 1. bridge = await waitForEvenAppBridge()
 * 2. settings = await loadSettings(bridge-backed store); mount the phone settings form
 * 3. renderer.createPage()  (required before the glasses mic opens)
 * 4. start STT engine; bridge.audioControl(true, source)
 * 5. onEvenHubEvent: audioEvent → stt.push; input → toAction → ask / preset / mic / exit
 * 6. STT handlers → TranscriptStore → renderer.setCaption
 * 7. CueEngine (src/cues/engine.ts) fed with STT partials/finals/utterance ends; its events →
 *    cue view (lens), phone, status.report('llm', …); quick actions → engine.runAction
 * 8. On resume / visibility change: verify audio + STT socket, recreate what died.
 *    On exit: audioControl(false), stt.stop(), unsubscribe, renderer.dispose().
 * 9. Settings saved mid-session: restart STT (resets the reconnect budget); LLM picks up new
 *    settings on the next ask.
 * 10. Every failure (mic, STT, settings, LLM) goes through status.report(); the status line
 *    shows pickStatus(). AI output goes only to the AI pane.
 */
export {}
