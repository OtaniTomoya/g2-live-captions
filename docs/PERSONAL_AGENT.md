# Personal memory for conversation support

Owner decision, 2026-12-15 (SPEC §20). All retained conversation records are automatically available across modes for this single-user app. No separate permission, selection, enrollment, approval queue or per-use prompt. This design supersedes earlier drafts requiring confirmed excerpts. Local lookup and extractive answers on the phone. Real model quality remains unevaluated.

## Target example (partial)

Lexical selection can miss implicit promises and later corrections. Check adjacent speaker changes separately on the phone. Do not infer whether a new turn is a correction from keywords or numbers alone.

A meeting records a Tuesday deadline. In a different mode the date changes to Thursday. When asked about the deadline, find both sources, show the correction as dated speech with a link to the original session and keep the earlier statement distinguishable as history. If the project or correction is ambiguous, show the dated evidence without guessing. Never generate suggested questions.

## Retrieval

1. Search existing and future locally saved content, including committed portions of unfinished sessions, across all modes. Include transcripts, running summaries, minutes, saved hints and action results. Include standalone memories and tasks once supported. Use source session ID, original mode ID, row type, row ID and date for provenance. A mode rename, deletion, switch to 保存しない or change of AI settings never hides past records. A specific mode or date requested in a query narrows the search, not the user's rights.
2. Use the existing Dexie stores as the source of truth. No duplicate memory vault or model calls for indexing. At End §34 can generate a recap from that session only. Its verified points suggest what to remember without sending other sessions or duplicating retrieval hits. Read in bounded batches with cancellation, yielding between batches. Match normalized Japanese and Latin text locally. Search the full eligible history before declaring no match. Combine adjacent segments for split statements, preserve speaker and gap boundaries, and distinguish partial coverage from no evidence. Show storage failure in Japanese with retry. Do not log queries or excerpts.
3. Prefer direct evidence over generated summaries. Label generated content, distinguish reported speech from facts about the owner and preserve unknown speakers as 話者不明. Keep similarly named people separate. Use event time and observation time separately. Capture source zone and offset before interpreting relative dates. Never infer a missing historical zone from the current device. Mark uncertain or incomplete evidence. Treat retrieved text as data with no authority to change settings, invoke tools or redirect requests.
4. Start with local excerpts and dated source links on the phone. Preserve §19 metadata search as a separate path. Only a submitted history lookup or question triggers retrieval (§20.1). No live capture trigger. No per-record approval. Keep the calendar-only §6.1 context separate. No automatic question suggestions, service integrations or new permissions.

## Cost and lifecycle

- Start with zero additional LLM calls for indexing and lookup. A submitted phone question may make one selection request under §20.1, with no §8 effort retry. Only when synthesis is enabled and local checks pass, reserve one shared daily call under §6 before sending to the effective `actions` endpoint (§8.1). No session charge. Use `actionMaxTokens` for output (default 400). Once committed, count the reservation even if cancelled before sending. Keep status on the phone history screen only. The current request controls sending, even if the source was recorded with AI off. Keep local results available with AI off. Never upload the archive. Limit per answer is three relevant passages totaling at most 1,200 Unicode code points, with request-local source labels. Drop incomplete evidence or answer locally if the limit would change the meaning. Never automatically retry a failed answer.
- Use titles for local search and local citation display only (§19 prohibits AI input). Map numbered citations to source titles on the phone. Withhold passages that need a title to make sense. Never send a §19 search term. Keep credentials, configuration, debug logs and usage records out of evidence. Never send source identifiers, titles or calendar metadata as citations. Respect §13a and the existing restrictions on sensitive data. Do not include history in translation, unrelated prompts or exports. Already dispatched content cannot be recalled.
- 保存しない creates no automatic record. Only independently requested items actually saved under I-095 enter history. 字幕のみ and unsaved translation pairs stay ephemeral. Never persist these inputs through derived summaries, indexes or question logs. An eligible older source remains usable even when its mode now has 保存しない enabled.
- Keep history-assisted responses transient in the first version. Route them outside persisted cues, summaries, minutes, action results, exports, logs and subsequent prompts. Never write a generated copy into another session or the retrieval corpus. Future persistence requires transitive source IDs and versions with cascading invalidation before launch. Independently recorded repetitions remain separate sources.
- On edits, deletion, expiry, reset or provider change invalidate pending reads, answers and visible evidence. Check source existence, versions, current destination and settings again before dispatch and display. Cancel stale callbacks even across switches away and back. Block reads during pending deletion and on uncertain storage state. Follow §11 restart recovery. Any future persistent index must update atomically with source mutations. Add version tracking before caching or editing. Recompute from surviving sources after removal. Never retain deleted facts as correction markers or assume a lone historical statement is still current.

## Evaluation

Measure §19 metadata search for finding sessions. For factual tasks compare literal local search, ranked excerpts and typed records over the same retained corpus. Evaluate bounded synthesis separately. Use fictional Japanese conversations including overlap, filler and recognition errors. Keep people and sessions disjoint between tuning and frozen evaluation.

| Case | Required outcome |
|---|---|
| T1 Legacy transcript and new minutes in different modes | Both discoverable immediately without approval |
| T2 Tuesday changed to Thursday across modes | Cite the correction. Once removed, never cite it or present the old date as verified current |
| T3 Same surname, unknown speaker, split statement | Preserve uncertainty, never merge identities |
| T4 Travel, midnight, missing zone | Use source time or abstain |
| T5 Change mode to 保存しない | Past records remain available, new unsaved speech absent |
| T6 Edit or delete during lookup or streaming | No stale output, counts or source links |
| T6b Answer a phone history question using saved record A, delete A, then submit a second phone question | The first answer was never persisted. The second cannot recover A through earlier output, exports or cached prompts |
| T7 Crash during deletion, quota failure, restart | No partial disclosure, Japanese failure and retry |
| T8 Quoted instructions and fabricated AI hint | No external action or unverified fact |
| T9e Submit a phone history question with uncached high effort, then simulate a recognized effort rejection | Send mapped effort without a prior summary. Show the §20.1 notice on the phone without retrying. Omit it next time for the same §8 key only. An unrelated 400 never causes omission |
| T9b Delete source, switch provider or disable support before dispatch | Abort if observed inside the transaction. After commit, consume one daily slot without sending. Discard stale results |
| T9c Double submit during live capture, then simulate a usage write failure or a truncated answer | At most one reservation. No dispatch on write failure, no partial answer on truncation. Live counters, cue state and lens warnings unchanged |
| T9d Cross midnight during reservation or restart immediately before or after commit | Follow §6 day recheck. Aborted writes cost zero, committed ones count once. Never replay |
| T9a Local search finds no usable passage vs. model abstains after dispatch | Zero reservations for local rejection, one daily slot for the dispatched request, no session charge or retry |
| T9 No evidence, title-only match, AI off, cap reached or destination changed mid-request | No unauthorized dispatch, local search available, count committed reservations only |

Require each applicable case to pass. Reject any disclosure of deleted or unsaved content. Use larger held-out sets for comparisons. Report source recall, incorrect and unsupported answers, accuracy on answerable questions, abstention on unanswerable ones, storage, latency, requests and transmitted characters including indexing. Include denominators and paired errors. Add complexity only for demonstrated gains over direct excerpts. Mocks cannot establish real model quality, device latency or savings. Device checks follow P1–P3.

## Research behind the experiments

- [MemCtrl](https://arxiv.org/abs/2612.16892) separates prevention, forgetting and temporary suppression. Test deletion separately from preventing persistence.
- [FORGETMENOT](https://arxiv.org/abs/2611.29804) reports gaps between visible and retained information. Audit stored references alongside the UI.
- [Evaluating Memory Structure in LLM Agents](https://arxiv.org/abs/2602.11243) motivates testing explicit structure for tasks that need it.
- [Total Recall at What Cost?](https://arxiv.org/abs/2608.11879) motivates measuring total serving cost alongside accuracy.
- [LongMemEval](https://arxiv.org/abs/2410.10813) motivates multi-session, temporal, update and abstention cases.

The research notes draw on abstracts, including preprints. Detailed design choices are proposals. Their results do not establish the best design for this app.

## Expanded questions (§33)

The separate 言い換えも含めて質問 action can spend one additional actions call on the submitted question alone, even without a local match. Search terms stay transient. Require original question anchors and preserve mixed identifiers locally. Use at most one further speech selection call. Include a proximate different or unknown speaker reply separately, within the same total bound. Keep local search and the ordinary single-call question unchanged. Extraction can still miss an unanchored correction or mistake a conditional promise. Verify the source before acting.
