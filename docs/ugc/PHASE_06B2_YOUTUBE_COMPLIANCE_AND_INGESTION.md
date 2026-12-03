# Phase 6B.2 — YouTube policy compliance and ingestion readiness

Updated: 2 December 2026.

Local verdict: **PASS offline**. Retention and capability rules are enforceable. Operational YouTube responses withhold unapproved derived metrics and omit expired API data. The completed Phase 6B.1 execution was not repeated. No provider was called. The persistent validation database was not modified. Additional expenditure is ₹0.

This pass does not mean YouTube has approved derived metrics or extended storage.

## 1. Phase verdict

The calculation code from Phases 3 and 5 remains in place for fixture tests. Operational readers now require a server-side approval record before they return those calculations for YouTube. An environment flag is not that record.

The live observation in `.ugc-validation/youtube-operational-sync-6b1.json` is not sufficient to ingest through the existing execution contract. It was not imported.

## 2. Official policy references

Reviewed on 2 December 2026:

- [YouTube API Services Developer Policies](https://developers.google.com/youtube/terms/developer-policies), last updated 2026-11-06.
- [Additional policies for derived metrics and data storage](https://developers.google.com/youtube/terms/derived-metrics-policy), last updated 2026-09-14.
- [Complying with YouTube's Developer Policies](https://developers.google.com/youtube/terms/developer-policies-guide), last updated 2026-09-14.
- [Audit and Quota Extension Form](https://support.google.com/youtube/contact/yt_api_form). The form was not submitted.

Requirements for this non-authorized client:

- III.E.4.d: non-authorized API data may be stored only as needed and for no longer than 30 calendar days, then deleted or refreshed.
- The III.E.4.b note: statistics retrieved without channel-owner authorization, including a subscriber count, must not be stored for more than 30 days.
- III.E.4.g: a user request to delete stored data must be completed within 7 calendar days, and the product must say that this does not delete YouTube's copy.
- III.E.4.h: the client must not replace API data with independently calculated data or create derived metrics, except where Section L applies.
- Section L: the additional derived-metric and 36-month statistical storage terms apply only after the developer has applied through the quota form, from 1 June 2026, and YouTube has accepted the analytics use case.

The policies guide also lists some simple calculations, such as an average or a graph of a raw count, as examples of acceptable metrics. That guide is not an approval for this project. This phase keeps those calculations out of operational YouTube responses until an approval record exists. That is stricter than the guide's example list and matches the fail-closed requirement.

An API key, a quota balance, or `UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED` is not evidence that YouTube granted the Section L amendment.

## 3. Data inventory

| Location | YouTube data | Class |
| --- | --- | --- |
| `ugc_creators` | Display name entered by an operator | User-supplied |
| `ugc_creator_accounts` | Channel id and canonical URL | Provider identity plus operator input |
| `ugc_content` | Video id, title, duration, publication time | Provider metadata |
| `ugc_content_associations` | Ownership link and publication time | Operational metadata |
| `ugc_account_metric_snapshots` | Subscriber count, view count, video count, name, handle | Provider statistics and metadata |
| `ugc_content_metric_snapshots` | Views, likes, comments | Provider statistics |
| `ugc_provider_executions` | Earlier fixture or validation executions | Operational metadata |
| `ugc_ingestions` | Ingestion progress | Operational metadata |
| `ugc_synchronizations` | None today | Operational metadata |
| Analytics and comparison responses | Raw counts and, before this phase, ratios, averages, rankings, and growth | Raw provider metrics and derived metrics |
| Genre collections | Empty | Not stored |
| `.ugc-validation/youtube-operational-sync-6b1.json` | Compact channel and video statistics from the live read | Provider statistics in an execution record |
| Documentation for Phase 6B.1 | The same live counts and titles | Copies outside the database |
| Logs and backups | Not separately inventoried | Possible additional copies |

Deleting a MongoDB snapshot does not remove the execution lock or the phase document. Those copies have to be handled on their own retention schedule.

## 4. Policy capability architecture

`services/ugc/policy/capabilities.js` resolves capabilities from a server-side approval object. The object must name policy version `youtube-derived-metrics-2026-09-14`, project `guidexpert-ugc`, client `GuideXpert UGC Analytics`, an approval date, a non-environment evidence reference, and at least one known use case. Browser and environment-flag sources are rejected.

Until that record exists, derived analytics and extended retention are false. Standard public-data access remains subject to the 30-day rule. Operational routes set this mode themselves. A query parameter cannot turn it off.

## 5. Retention enforcement

`services/ugc/policy/retention.js` measures 30 calendar days, or 36 calendar months for statistics only when extended retention is approved. Titles, descriptions, and names stay on the 30-day deadline either way. `refuseTimestampRewrite` rejects a changed retrieval time.

Operational YouTube reads drop snapshots and content whose original observation time is past the deadline. The synchronization overview also skips an expired YouTube account snapshot, so its provider-reported content count is not returned. Instagram rows are not removed by this rule. The stored validation observations from 30 November 2026 are still inside the window on 2 December 2026, so their raw counts can still be shown. Their averages and ratios are withheld.

## 6. Cleanup preparation

`services/ugc/policy/retentionService.js` lists expired YouTube rows, returns a dry-run plan, and can delete a bounded batch on a disposable database. It refuses to delete when the database name is `ugc_validation`. Instagram rows are not included. Audit events store ids and counts, not metric payloads. No TTL index was added.

A read-only plan against `mongodb://127.0.0.1:27018/ugc_validation` at the live observation time found no expired account snapshots, content snapshots, or content rows. That plan was not executed.

The execution lock should remain until an owner decides how to redact its statistic fields. The retention deadline for that live retrieval is `2027-01-01T15:25:25.639Z`. Before that time, the owner should redact or remove provider statistics from the lock, from Phase 6B.1 documentation, and from any log or backup that copied them, while keeping the attempt id, status, and quota counters. This phase did not delete those copies.

## 7. Data deletion workflow

`services/ugc/policy/deletion.js` records a `stored_api_data` request only when the requester is the account's `createdBy` and the creator id matches. A second creator cannot be deleted by an arbitrary user. The due time is 7 calendar days after the request. Processing is replay-safe, writes counts rather than payloads, and does not call YouTube. It also refuses `ugc_validation`.

## 8. Analytics restrictions

Operational YouTube responses now withhold:

- Average, total, and median views, likes, and comments across a sample.
- View-based and subscriber-based engagement ratios.
- Audience growth and historical growth series.
- Posting distributions and frequency.
- Ranked videos and calculated comparison differences.
- Format shares and average performance.

Provider-reported subscriber, view, and video counts remain when they are inside the retention window, with their availability labels. Fixture tests still call the calculation engine without operational mode, so the Phase 3 and Phase 5 suites still see the calculated values.

Genre classification and AI recommendations were already unavailable. They remain unavailable. Content categorization is a Section L use case and is not enabled.

The local preview for the stored YouTube account returned HTTP 200, subscriber count `37100000`, engagement status `withheld`, and `derivedAnalytics: approval_pending`.

## 9. Existing live observation replay feasibility

The lock contains the channel id, handle, title, subscriber count, total views, video count, uploads playlist, one observation time, and five videos with id, title, publication time, duration, views, likes, and comments.

The existing ingestion contract also requires a Mongo account id and a succeeded `UgcProviderExecution`. The lock has neither. It also omits follower and following availability, description, badge, permalink, caption, and a per-video retrieval time. Those values were not invented.

`replayPlan` therefore returns `import: not_available` and does not create an execution or a synchronization row. A fixture channel was persisted twice on a disposable database through the existing ingest function. The second call reused the same execution and did not add a snapshot. The live lock file was unchanged.

## 10. Quota reconciliation preparation

`proposeQuotaReconciliation` does not write. For the completed lock and a budget day that has not yet stored this attempt id, the proposed action is `record_once` with a delta of 3 shared units. A second call that already contains the attempt id proposes delta 0.

The stored YouTube budget day still shows `consumedQuota` 3 from before this live read. It was not updated. Application-recorded quota, one-shot quota, and project-wide quota are separate. Project-wide consumption and the remaining quota are `unverified`. This phase does not say the remainder is 9,997.

## 11. Frontend changes

The YouTube, analytics, comparison, and synchronization views show the policy states returned by the server: connectivity, pending ingestion, standard retention, pending derived analytics, pending extended retention, and disabled live synchronization. Genre analytics remains unavailable and now states that categorization needs approval. Calculated components stay in the code and render the pending state instead of a ratio.

The production frontend build completed. Existing chunk-size warnings remain.

## 12. Test results

`node --test test/ugcYouTubePolicy.test.js` passed 7 of 7 on the verification re-run. The cases cover the 30-day boundary, immutable retrieval time, metadata excluded from extended retention, rejected approval sources, expired suppression on the account report and the synchronization overview, dry-run and idempotent deletion, Instagram isolation, the persistent-database refusal, the 7-day deletion workflow, replay refusal, fixture replay, and quota idempotency.

The analytics, analytics API, comparison, comparison API, operations, operations API, synchronization, and YouTube preparation suites passed 50 of 50 on the same re-run.

The UGC frontend tests passed 28 of 28. `vite build` succeeded. Existing chunk-size warnings remain.

## 13. Application approval draft

`docs/ugc/YOUTUBE_ANALYTICS_APPROVAL_APPLICATION.md` is the unsent draft. It requests Analytics & Reporting for public data only. It records the 30 November feasibility read, the 30 November local validation write, and the 2 December controlled check. Legal name, contacts, project number, public URL, privacy policy, demo access, and screencast are marked missing. The draft does not describe the deletion service as a public form, and it does not describe the cleanup service as a scheduled job.

## 14. Data preservation

The validation database still has 2 creators, 2 accounts, 2 account snapshots, 10 content items, 10 associations, 10 content snapshots, 3 ingestions, 0 synchronizations, and 5 provider executions.

Instagram remains reserved $0.50 and settled $0.003233, with the retry authorization closed. Gemini remains reserved $0.025821, remainder $0.974179, actual billed amount null, and the Gemini lock `stopped`. The YouTube lock remains `completed`. `.env`, `vercel.json`, and financial records were not modified.

## 15. Remaining blockers

- YouTube has not accepted derived analytics or 36-month statistical retention.
- The live observation cannot be ingested until a separately approved import supplies the missing execution link without calling YouTube again.
- The one-shot quota is not yet linked to the budget day.
- The execution lock and the Phase 6B.1 document still contain provider statistics and need an owner decision before 1 January 2027.
- Privacy policy, project number, and demonstration material are missing from the audit draft.
- Phase 4B.2 and Phase 5B were not started.

## 16. Exact next owner actions

1. Fill the missing identity, project number, privacy policy, and screencast fields in the draft, then decide whether to submit the audit form. Do not treat this document as a submission.
2. Decide whether to authorize one import of the completed observation. That import still needs an execution record created without a new provider request, and it must keep the original retrieval time.
3. Decide whether to apply the quota reconciliation of 3 shared units once, keyed by `phase-6b1-youtube-one-channel-latest-5`.
4. Before `2027-01-01T15:25:25.639Z`, redact provider statistics from retained copies that are outside MongoDB, including the execution lock and the Phase 6B.1 report.
5. Do not retry Gemini, enable classification, enable live synchronization, or run the YouTube command again.
