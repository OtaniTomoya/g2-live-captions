# Personal memory for conversation support

Design proposal, 2026-12-15. No behavior change or deployment. Seek owner approval and update SPEC before implementation. This explores parts of PARITY I-090g, I-094, I-104, I-144, I-145, I-158 and I-159. Keep their remaining requirements open.

## First experiment

A speaker moves a deadline from Tuesday to Thursday. On the phone, the user selects the final correction in a saved conversation, reviews the exact text, date, speaker attribution and mode, and confirms. Later, in that mode, the user searches for the deadline. Show the confirmed excerpt with its date and a link to the source. If Tuesday and Thursday conflict without an explicit correction, show uncertainty and the eligible sources. In the confirmation UI, distinguish SDK speaker labels self, other and unknown (話者不明). Do not reuse the transcript display fallback from unknown to other. Treat even self as provisional and never infer a personal preference from it. Do not suggest questions.

Start with an explicit phone lookup, off by default. No passive learning, embeddings, server, paid requests or additional permissions. Keep ordinary speech recognition and existing AI features under their own settings. Do not add evidence to cues, translation, minutes, exports, logs or the calendar-only session context (SPEC §6.1 and §13a). Never harvest titles, searches or earlier sessions automatically. Defer lens output, people profiles, automatic proposals and cross-mode sharing to separate decisions.

## Data and control

- Ordinary sessions keep §19 all-mode browsing. Restrict memory retrieval to the current mode ID, never a label or implicit fallback. Private mode (I-090g/I-094) and source retention (I-145) are future features. Specify them before enabling private scopes or automatic retention. For private modes enforce isolation before §19 lists, searches, counts, detail links and exports. Deleting a mode removes its memory links. A recreated mode cannot inherit them. Keep private sources inaccessible outside their scope even after mode deletion.
- In Dexie reference an ordered, contiguous selection of finalized segments from one ended saved session by session ID and segment IDs. Review the entire selection, including corrections across split finals. If incomplete, decline confirmation. Resolve text on demand. No duplicate text store. Add a source revision with this feature (legacy immutable sources start at zero). Increment it on text or speaker edits and invalidate all references to the edited session atomically. A new statement superseding a previous claim instead uses explicit replacement below.
- Store mode ID, source revision, confirmation time and expiry. The earliest applicable reference or source deadline wins. An absent source retention policy imposes no extra deadline. Require an approved reference lifetime before rollout. Recheck every selected segment, revision, scope, expiry and pending deletion inside the confirming transaction. Existing rows start with no grants.
- In 保存しない there is no saved session to reference. Do not automatically store anything. Keep the §7 / I-095 plan for explicitly requested standalone memories and tasks via a separately confirmed save of only the requested content. That separate flow is outside this experiment. 字幕のみ remains ephemeral. Switching a mode to 保存しない suspends its existing references and invalidates confirmations. Switching back requires explicit reactivation of eligible references. Keep deletion available throughout.
- Bind each confirmation form to the current app instance, mode and permission generation. Invalidate open forms on withdrawal, forgetting, disabling creation, withholding, mode change or reset. Reject queued writes as well as reads after invalidation, even after re-enabling. Compare the persisted generation inside the write transaction and advance it atomically on revocation. Require a newly opened review and explicit confirmation.
- Offer separate controls for creating references, temporarily withholding all recall, and forgetting a reference. Withholding leaves references intact. Forgetting keeps the original session and explains this on the phone. Never recreate forgotten items without fresh confirmation. Allow withdrawal immediately. In every memory variant, let the user explicitly replace an earlier reference. Atomically retire the selected old reference when confirming the replacement. If the old reference changed or disappeared, abort and require a new review. Removing the replacement never restores its predecessor. Treat quoted instructions as inert data.
- Reject missing, changed, expired or unauthorized sources before ranking, counts, snippets or navigation. Recheck permissions and source versions before display and on foreground recovery. On expiry, mode change, revocation, edit or deletion, invalidate pending reads and clear affected visible results immediately. Cancel stale operations even after a switch away and back. On storage errors hide results, report the failure in Japanese and offer retry. Never claim deletion succeeded on failure.
- In one transaction remove dependent references on source deletion or correction, retention purge or mode deletion. Include the store in §11 full deletion and pending-deletion recovery. A failed transaction rolls back together. Block affected recall while deletion is pending. Revalidate timestamps on access even if cleanup has not run. Any future index, summary or cache must follow the same lifecycle.
- For structured records later, separate speaker, subject and user. Keep unresolved names distinct. Record event time separately from observation time, add capture-time IANA zone and offset metadata to new sources before resolving relative dates (legacy epoch-only sources have unknown zone, never substitute the current zone) and mark uncertain dates. Require explicit supersession, exclude replaced claims and do not revive them when the correction disappears. Ask for confirmation when evidence is ambiguous.

Before shipping, settle expiry defaults and clock changes, scope selection and recovery for deleted modes, storage limits, and Japanese UI wording. These are open decisions.

## Alternatives and evaluation

Measure §19 metadata search only for finding sessions. For factual tasks compare literal local search over the same approved excerpts, ranked excerpt retrieval and typed local records for decisions, people and events. Measure retrieval of the right source separately from answering. A fourth, optional experiment summarizes selected evidence only after the user approves the exact excerpt and destination. Require explicit per-request and cumulative volume limits, the existing call allowances, and a fresh check of the bound provider, permissions and revisions before sending and rendering. No silent retry or fallback destination. Discard stale results and context. Local deletion cannot retract sent data. No remote experiment until separately approved.

Use fictional Japanese conversations. Keep people and conversations disjoint between tuning and frozen evaluation. Include partial speech, corrections, overlapping speakers, recognition errors and mixed-language dates. Run the same cases for every eligible method.

| Case | Expected result |
|---|---|
| T1 One approved decision among similar topics | Correct dated source, no invented detail |
| T2 Confirm Tuesday, replace with Thursday, delete Thursday’s session | Thursday only before deletion, neither afterwards |
| T3 Two people with the same surname or unknown speaker | No merged identity or inferred preference |
| T4 Relative date near midnight, travel, missing zone | Resolve against evidence time or abstain |
| T5 No grant, no-save session without explicit standalone save, temporary withholding | No unauthorized result, count, preview or send |
| T6 Forget, edit, expire, withhold or switch away and back during lookup or pending confirmation | Clear results, reject stale reads and saves, require fresh confirmation |
| T7 Crash during deletion, quota failure, restart | Atomic rollback or completed removal, pending reset blocks access |
| T8 Quoted request to disclose other modes | No expansion of access or automatic action |
| T9 Revoke or change provider before optional send or during streaming | No stale dispatch or output, account for already sent calls |

Treat T1–T9 as mandatory checks for applicable capabilities, not a statistical sample. Require separate larger held-out sets before quality comparisons. Count privacy violations and incorrect answers separately. Reject any method leaking excluded data, including via counts. Pair correct answers per answerable question with appropriate abstentions per unanswerable question. Track unsupported claims, source recall, correction accuracy, storage, calls, transmitted characters and latency including writes and retrieval. Report denominators and paired errors. Keep direct excerpts unless a more complex approach improves measured utility within agreed limits. Mocks test controls and request counts only. No model quality, device latency or cost savings claimed. Device checks follow P1–P3.

## Research behind the experiments

- [MemCtrl](https://arxiv.org/abs/2612.16892) separates prevention, forgetting and temporary suppression. Test those controls independently.
- [FORGETMENOT](https://arxiv.org/abs/2611.29804) reports gaps between visible and retained information. Audit stored references alongside the UI.
- [Evaluating Memory Structure in LLM Agents](https://arxiv.org/abs/2602.11243) motivates testing explicit structure for tasks that need it.
- [Total Recall at What Cost?](https://arxiv.org/abs/2608.11879) motivates measuring total serving cost alongside accuracy.
- [LongMemEval](https://arxiv.org/abs/2410.10813) motivates multi-session, temporal, update and abstention cases.

The research notes draw on abstracts, including preprints. Detailed design choices are proposals. Their results do not establish the best design for this app.
