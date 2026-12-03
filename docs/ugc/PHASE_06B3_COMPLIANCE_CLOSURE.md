# Phase 6B.3 — YouTube compliance closure

Updated: 2 December 2026.

Local verdict: **PASS OFFLINE**. This is not production readiness and it is not a statement that the client is fully compliant or that YouTube has approved the use.

Retention is enforceable on operational readers. Dated expired YouTube provider fields can be removed by the cleanup service on a disposable database. The cleanup cron is prepared and not activated. Deletion requests can be recorded, and processing is blocked because the channel owner cannot be verified. Additional provider expenditure is ₹0. The persistent validation database was not modified. The completed execution lock was not modified.

## 1. Phase verdict

PASS OFFLINE, with the blockers in section 20 still open. Tests passing does not make the workspace compliant.

## 2. Initial implementation audit

Both worktrees are `feat/ugc-intelligence-platform`. Backend HEAD `5530d4c`. Frontend HEAD `e76d346`. Existing uncommitted UGC, JEE, and CRM work was left in place. Nothing was committed.

Phase 6B.2 had a fail-closed capability resolver, 30-day snapshot maths, operational withholding of derived YouTube metrics, and a deletion function that treated `createdBy` as authority and had no HTTP route. That authority rule was wrong for a YouTube channel owner. Account and content documents could still return provider identity after snapshot expiry. Cleanup had no lease, no time limit, and no schedule guard. `vercel.json` already has sub-daily crons and a 60-second function limit. It was not edited. The privacy policy in the product is a footer anchor, not a YouTube API notice.

## 3. Official policy requirements

Reviewed previously on 2 December 2026 and applied again without weakening:

- Developer Policies, updated 2026-11-06. III.E.4.d and the III.E.4.b note limit non-authorized API data, including subscriber counts, to 30 calendar days. III.E.4.g requires deletion of stored data within 7 calendar days after a valid user request, and the product must say this does not delete YouTube's copy. III.E.4.h restricts derived metrics except where Section L applies.
- Derived-metrics policy, updated 2026-09-14. Section L, including 36-month statistical storage, applies only after YouTube accepts the amendment.
- The policies guide's examples of simple averages are not an approval for this project. Operational YouTube responses still withhold those calculations.
- The audit form was not submitted. An API key is not approval.

Project restrictions that are stricter than a possible reading of the guide: operational YouTube history series, averages, ratios, rankings, and comparison differences stay withheld.

## 4. Data inventory

`docs/ugc/YOUTUBE_API_DATA_INVENTORY.md`.

API identifiers are classed as provider metadata and follow the 30-day rule. Operator display names are user-supplied. Fixture values are synthetic. There is no analytics cache collection.

## 5. Retention enforcement changes

`isExpired` already treats a missing or invalid timestamp as expired. Operational account reports, creator reports, the directory provider total, the synchronization overview, and creator account responses now drop expired YouTube snapshots or hide the provider identity those snapshots support. Content detail withholds YouTube engagement and history series when the route is operational. Instagram calculations are unchanged.

Reading a report does not write a new timestamp. Replaying one execution still stores one snapshot. A newer execution can refresh the current content row. It does not rewrite the older snapshot.

## 6. Metadata retention changes

Verified YouTube channel ids, handles, and profile URLs are hidden when the newest snapshot is expired or when no retrieval timestamp exists. The stored row is not rewritten by a read. Cleanup redacts a YouTube account only when its newest snapshot is expired: the channel id and handle are cleared and the stored URL becomes an internal redaction token. Instagram accounts are not redacted.

Undated verified YouTube identities are withheld from responses and counted as missing retention metadata. They are not auto-deleted, because a permitted deadline cannot be calculated. That capability stays blocked.

## 7. Cleanup service

`services/ugc/policy/retentionService.js` plans a dry run with no writes, deletes a bounded YouTube batch, redacts dated expired account identity, and records a run with counts and ids. A second worker receives `cleanup_in_progress` while one run is `running`. A zero time limit returns `cleanup_time_limit` without deleting. An injected failure marks the run `failed` and releases the lease. Database name `ugc_validation` is refused. No TTL index was added.

Proposed query index, not created: YouTube content by `lastObservedAt`, and YouTube account snapshots by `observedAt`. The current batch sorts and limits in memory. That is acceptable for the local validation size and is a scale blocker for a large production collection.

## 8. Scheduling preparation

`GET` and `POST /api/cron/ugc-retention-cleanup` use the existing cron secret. Without `UGC_RETENTION_CLEANUP_ENABLED=true` the handler returns 403 `cleanup_not_activated`. The route is not in `vercel.json`.

Proposed schedule, not activated: `15 * * * *`. Hourly is the minimum that can meet a deadline that falls at an arbitrary minute. A daily job would miss the exact 30-day instant. The function `maxDuration` in `vercel.json` is 60 seconds. The cleanup time limit used by the handler is 20 seconds, with a batch of 25. A backlog larger than one batch needs later runs. Compliance marks cleanup overdue when an expired snapshot is more than six hours past the 30-day mark.

The Vercel plan was not re-read. The repository already declares every-minute crons, so a plan that only allows a daily cron could not host the proposed schedule. That is a production blocker until the owner confirms the plan. No new worker was added.

## 9. Deletion workflow

`POST /api/admin/ugc/deletion-requests` records `stored_api_data` for a creator id and account id that match. A handle, profile URL, or channel id is rejected. A mismatched creator or platform returns the same invalid-subject response. The due time is seven calendar days. Processing returns `subject_verification_unresolved` and does not delete. Duplicate keys do not create a second request. The persistent validation database is refused. The admin page at `/ugc/admin/deletion` shows status, dates, and the YouTube non-deletion notice. It does not show a channel handle.

## 10. Authorization architecture

UGC routes still require the module flag, an admin session, and the UGC section. `createdBy` is the registering administrator. It is not the YouTube channel owner. Browser fields `verified` and `approval` are rejected on the deletion route. Capability changes from the browser are refused. Operational analytics routes ignore a client approval object because they do not read one.

## 11. External data-copy findings

`docs/ugc/YOUTUBE_EXTERNAL_DATA_RETENTION_RUNBOOK.md`.

Phase 0D and Phase 1F are tracked, so Git history contains those statistics. The 2 December lock is gitignored and was not edited. Phase 6B.1 documentation is untracked. Backups and CI artifacts were not inspected outside the working tree and were not deleted.

## 12. Privacy policy draft

`docs/ugc/YOUTUBE_API_PRIVACY_POLICY_DRAFT.md`. It describes the implemented 30-day rule, the inactive cleanup, and the blocked deletion processor. Legal name, address, contact, and public URL are marked missing. It is not published.

## 13. Compliance monitoring

`GET /api/admin/ugc/compliance` is read-only. It reports approval pending, cleanup not recorded until a run exists, expired-batch counts, deletion counts, external copies as `pending_owner_redaction` while the lock still has an observation, and scheduling `not_activated`. The overall value is `not_operationally_compliant`. It does not call a provider.

## 14. Approval enforcement

`resolveCapabilities` still ignores environment flags and rejects browser evidence. HTTP analytics and comparison routes set operational mode themselves. Fixture callers that do not set operational mode still exercise the calculation code. Content-detail engagement and history for operational YouTube are now withheld as well. Sorting the library by a raw like count uses provider statistics on rows that are still inside retention. It does not sort by a withheld ratio.

## 15. Test results

`test/ugcYouTubePolicy.test.js`: 8 passed. Coverage includes the 30-day boundary, invalid timestamps, expired identity withholding, dry-run, idempotent deletion, Instagram isolation, the validation-database refusal, cleanup lease and time limit, deletion verification block, cross-account and cross-platform rejection, replay, and quota proposal.

Analytics, analytics API, comparison, and comparison API, run with the policy file: 30 passed, 0 failed.

Creator management, content persistence, ingestion, operations, and synchronization: 49 passed. Creator tests wait for local indexes before assertions because loading the retention models made index creation slower than the first request.

## 16. Production build

UGC frontend tests: 30 passed, 0 failed, across 7 files. `vite build` completed in 4.65s. The existing chunk-size and mixed static/dynamic import warnings remain. Frontend ESLint exited 0 on the deletion page, account report, and workspace layout. Backend ESLint is not configured in this package.

## 17. Validation database preservation

Read-only count of `mongodb://127.0.0.1:27018/ugc_validation` after the phase, with `autoIndex: false` and no writes: creators 2, accounts 2, account snapshots 2, content 10, associations 10, content snapshots 10, ingestions 3, synchronizations 0, provider executions 5, budget days 2, retry authorizations 1, deletion requests 0, retention runs 0. Instagram reserved $0.50, settled $0.003233, consumed quota 0. YouTube reserved $0, settled $0, consumed quota 3. YouTube lock status `completed`. Gemini lock status `stopped`, `actualBilledUsd` null. Cleanup and deletion refuse database name `ugc_validation`.

## 18. Provider expenditure

No YouTube, Apify, Instagram, or Gemini request was made. Additional expenditure is ₹0. Quota reconciliation was not applied. The 2 December observation was not imported.

## 19. Files modified

Policy services, retention run model, deletion model, creator presentation, analytics readers, operations overview, admin and cron routes, the read-only preview, the deletion page, account-report withholding, the approval draft, this set of documents, and the creator test's index wait. `vercel.json` and `.env` were not modified. The execution locks were not modified.

## 20. Remaining blockers

- YouTube has not accepted derived analytics or 36-month storage.
- Channel-owner verification does not exist, so deletion cannot be completed.
- Cleanup is not scheduled, and the Vercel plan was not confirmed.
- Undated YouTube identities remain stored and are only hidden.
- Provider execution request bodies can still contain a profile URL after 30 days.
- Tracked Phase 0D and Phase 1F documents, including Git history, still contain provider statistics.
- The 2 December lock and Phase 6B.1 document still contain provider statistics until `2027-01-01T15:25:25.639Z`.
- Privacy contact, project number, and demonstration material are missing.
- There is no production index migration for expiry queries.
- Live synchronization, classification, and the 2 December import remain disabled.

## 21. Required owner decisions

1. Supply the legal identity, contact, project number, and privacy URL, then decide whether to submit the audit form.
2. Choose a channel-owner verification method before any deletion is allowed to remove data.
3. Approve or reject the hourly cleanup cron and the `UGC_RETENTION_CLEANUP_ENABLED` flag. Confirm the Vercel plan can run it.
4. Approve redaction of the external copies, including a separate decision for Git history.
5. Do not enable derived analytics, extended retention, live sync, or another YouTube request from this phase.

## 22. Recommended next phase

Do not start Phase 6B.4 automatically. The next useful step is an owner decision on deletion authority and on scheduling, not another provider call.
