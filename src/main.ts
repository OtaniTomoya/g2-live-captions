/**
 * Startup and wiring.
 *
 * 1. bridge = await waitForEvenAppBridge()
 * 2. settings = await loadSettings(bridge-backed store); mount the phone settings form
 * 3. renderer.createPage()  (required before the glasses mic opens)
 * 4. start STT engine; bridge.audioControl(true, source)
 * 5. onEvenHubEvent: audioEvent → stt.push; input → toAction → ask / preset / mic / exit
 * 6. STT handlers → TranscriptStore → renderer.setCaption
 * 7. ask → streamAnswer(llm, store.recent(...)) → renderer.setAi (one request at a time;
 *    a new click while answering aborts the current one)
 * 8. On resume / visibility change: verify audio + STT socket, recreate what died.
 *    On exit: audioControl(false), stt.stop(), unsubscribe, renderer.dispose().
 * 9. Settings saved mid-session: restart STT; LLM picks up new settings on the next ask.
 */
export {}
