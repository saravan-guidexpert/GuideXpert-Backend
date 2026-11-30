# Phase 2C — UGC Synchronization and Refresh Engine

Status: **CONDITIONAL PASS, offline.** Simulated Instagram and YouTube synchronization completed on disposable databases. Succeeded provider results were ingested through the existing ingestion service. No live provider request was sent, and the persistent validation database was not changed.

Verification date: 30 November 2026.

No Instagram, YouTube, Gemini, or Apify request was sent. No media was downloaded. No Atlas database was opened. No `.env` change, feature-flag change, cron registration, `vercel.json` change, admin route, frontend change, or production deployment was made. Actual API expenditure is $0. Additional out-of-pocket expenditure is ₹0.

## 1. Phase verdict

The synchronization engine schedules intent and runs work through the existing durable execution engine and the existing ingestion orchestrator. It does not submit a provider operation itself and it does not start a second execution engine.

A synchronization, its provider executions, and its ingestion rows keep separate statuses. A failed or interrupted ingestion leaves the provider execution succeeded and does not submit that operation again. A new historical snapshot is created only by a new succeeded execution.

The charge-revision gap from Phase 2B is covered by a new recoverable revision record. That repair was tested on disposable databases only. The original unresolved $0.50 reservation was not changed.

Live synchronization is not authorized. Every new account policy is disabled until a caller explicitly enables it. Nothing in the application enables one.

## 2. Architecture and execution flow

```text
disabled policy
  -> explicit authorization sets enabled and nextEligibleAt
  -> scheduler or manual refresh claims one synchronization
  -> eligibility, cooldown, spending, quota, and unknown-charge checks
  -> createExecution on the existing engine, one idempotency key per synchronization and operation
  -> submitExecution, then the existing one-shot poller while a run is still open
  -> ingestExecution reads only the stored normalized result
  -> new account and content snapshots, older snapshots kept
  -> synchronization completed, partially_completed, failed, or left awaiting_ingestion
```

`runSynchronization` is the only driver. `runSchedulerOnce` selects due policies and expired synchronization leases, then calls that driver. `requestManualRefresh` calls the same driver after requiring a frozen caller budget policy and an actor id. Neither function is mounted on an HTTP route.

Passing `live: true` throws `provider_execution_disabled` before any database write. The sync module does not call `createLiveExecutionEngine`, `createLiveInstagramAdapter`, or `createLiveYouTubeAdapter`.

## 3. Files created and modified

Created:

- `models/UgcSyncPolicy.js`
- `models/UgcSynchronization.js`
- `models/UgcChargeRevision.js`
- `services/ugc/sync/policy.js`
- `services/ugc/sync/run.js`
- `services/ugc/sync/scheduler.js`
- `services/ugc/sync/manual.js`
- `services/ugc/execution/chargeRevision.js`
- `scripts/ensureUgcSyncIndexes.js`
- `test/ugcSynchronization.test.js`
- `test/ugcChargeRevision.test.js`
- `docs/ugc/PHASE_02C_SYNCHRONIZATION_ENGINE.md`

Modified:

- `models/UgcBudgetDay.js` adds `appliedRevisionIds` for the new revision path
- `services/ugc/ingestion/orchestrator.js` accepts stored `youtube_channel` and `youtube_uploads` results
- `services/ugc/validation/indexes.js` and `services/ugc/validation/runner.js` include the new indexes on disposable dry-runs
- `docs/ugc/UGC_INDEX_RUNBOOK.md`

Not modified: `reviseSettledCharge`, the live execution factories, `vercel.json`, `.env`, admin routes, and the frontend.

## 4. Synchronization lifecycle

Intent is `scheduled` or `manual`. Status is separate from the provider execution status and the ingestion status.

| Status | Meaning |
| --- | --- |
| `pending` | Recorded before provider work. Only this state can be cancelled, and only when it has no execution ids. |
| `processing` | A worker holds the synchronization claim. |
| `awaiting_provider` | An execution exists and the provider run is unfinished, or the invocation budget ended before the next poll. |
| `awaiting_ingestion` | The provider execution succeeded and ingestion has not completed. Recovery calls `ingestExecution` only. |
| `completed` | Every operation in the scope succeeded and was ingested. |
| `partially_completed` | At least one operation was ingested and another provider operation failed. |
| `failed` | No operation was ingested. |
| `skipped` | The creator or account was not eligible. No execution was created. |
| `cancelled` | A pending synchronization was cancelled before provider submission. |

The synchronization stores `executionIds` and `ingestionIds`. Idempotency keys are `syncId:operation`, so resuming the same synchronization returns the existing execution instead of creating another one.

A provider failure with `chargeState: unknown` stops the synchronization and blocks a later submission for that account until the charge is resolved. This phase does not resolve one.

## 5. Scheduling policy

`ensureDisabledPolicy` creates one policy per account with `enabled: false`, a 24-hour profile interval, a 24-hour content interval, a one-hour cooldown, and a maximum of five content items. `nextEligibleAt` stays null while the policy is disabled, so the scheduler cannot select it.

`authorizePolicy` is the only way to enable a policy, and only when the caller passes `enabled: true`. No application startup, route, or script calls it.

The policy stores `lastSucceededAt`, `lastAttemptedAt`, `nextEligibleAt`, `consecutiveFailures`, and, after a YouTube channel result, `uploadsPlaylistId`. A successful sync schedules the next eligibility one interval ahead. A failure doubles the cooldown, capped at 24 hours. The account document's `syncStatus` is still `never_synced`; schedule state lives on the policy so the account schema is not widened.

`runSchedulerOnce` is one database-backed invocation. It has no `setInterval`, no in-process timer, and no cron entry. It accepts a batch size of at most 25 and an invocation time budget. When the budget is already spent it returns `invocation_budget` and creates no synchronization.

## 6. Incremental synchronization behaviour

Before a content operation, the driver loads the platform content ids already associated with the account. Ids returned by the provider that are not in that set are `discoveredContentIds`. Ids that are already known are `refreshedContentIds`. A new execution creates a new snapshot. The same execution is ingested once.

The provider response is bounded by `maxContentItems`, which cannot exceed five for Instagram. YouTube uses the same cap as `maxResults` on one uploads page. The driver does not follow a YouTube `nextPageToken` and does not call `search.list`.

An id that is absent from that bounded page is left unchanged. It is not marked deleted. There is no deleted status on the content model.

Provider limits:

- The approved Instagram actor returns one recent page. It does not provide a cursor over the full archive, so older posts cannot be refreshed reliably from a later sync.
- YouTube uploads are paginated, but this phase reads one page only. Older videos outside that page are not refreshed and are not treated as removed.
- A YouTube metadata execution is atomic in the existing engine. If the uploads page fails after the channel call, the whole execution fails with an unknown charge and its channel is not ingested. A profile-only `youtube_channel` run remains available as a separate operation.

## 7. Instagram workflow

The mocked workflow validates the creator and account, requires a verified platform id, refuses a disabled policy, an active synchronization, a spending restriction, and an unresolved unknown charge, then submits through the existing engine.

Profile-only uses `instagram_profile` with the approved cap of $0.10. Content-only uses `instagram_content` with the approved cap of $0.40 and `resultsLimit` from the policy. A full sync runs profile first and content second. `includeViews` stays false. The request path is the primary actor `instagram-data-api/instagram-scraper`. The fallback actor is not enabled.

The engine still derives collaborator ownership from the stored owner id and the tracked account id. Ingestion keeps `owner_id_matches_tracked_account` or `owner_id_differs_from_tracked_account`. A missing view count stays missing. The verified account id is not overwritten.

The tests used a fake transport. No Apify request was made.

## 8. YouTube workflow

The mocked workflow reuses `createYouTubeAdapter`. A full sync uses `youtube_metadata`: one `channels.list` and one uploads page through `playlistItems.list` and `videos.list`. That is the existing three-unit metadata pass. `quotaProject` remains `unverified`. This phase does not treat the owner's earlier console check as a fresh quota measurement and does not assume 10,000 units.

Profile-only uses `youtube_channel`. Content-only uses `youtube_uploads` and refuses to run until a playlist id has been stored from a channel result. A 36-second video is stored as `video` with Shorts classification `unsupported`. Duration is not used to infer a Short.

A failed uploads page inside `youtube_metadata` leaves one failed execution, no content row, and an unknown charge. The next sync returns `unknown_charge` and does not submit again. Quota exhaustion is enforced by the existing reservation: with a caller quota of zero, no YouTube request is made.

## 9. Automated ingestion integration

After an execution reaches `succeeded`, the driver calls `ingestExecution`. The orchestrator still rejects a caller-supplied `result`. Completed ingestions with the same fingerprint return `replayed` and do not add a snapshot. A failed ingestion can be retried by resuming the same synchronization; the provider execution id stays the same.

`youtube_channel` and `youtube_uploads` now use the same persistence path as `youtube_metadata`. A channel result stores the profile. An uploads result stores content. Observation time remains the provider `retrievedAt` already stored on the normalized result.

A charge revision does not call ingestion and does not create an account or content snapshot.

## 10. Manual refresh preparation

`requestManualRefresh` is an internal function. It requires:

- `live` not set
- a frozen budget policy whose source is `caller`
- an actor id
- an enabled policy
- the cooldown window to have passed
- no active synchronization claim held by another worker
- no provider spending restriction
- no unresolved unknown charge
- a stored uploads playlist before a YouTube content-only refresh

It returns a structured code such as `unauthorized`, `budget_restriction`, `synchronization_disabled`, `cooldown`, `duplicate_synchronization`, `spending_restricted`, `unknown_charge`, or `playlist_unavailable`. It is not exported through `routes/ugcAdminRoutes.js`. No Sync or Refresh control was added to the frontend.

## 11. Concurrency and crash recovery

One active synchronization per account is enforced by the partial unique index on `pending`, `processing`, `awaiting_provider`, and `awaiting_ingestion`. A second worker receives `duplicate_synchronization`.

The scheduler claims a due policy with `findOneAndUpdate` on the same `nextEligibleAt` and an expired lease. Two workers cannot both claim that policy. An expired synchronization lease can be resumed by a different worker. Resume submits a queued execution once, polls a submitted run without a new POST, or ingests a succeeded execution without a new POST.

If the invocation budget ends while a run is still `submitted` or `running`, the synchronization stays `awaiting_provider`. The provider run is not treated as stopped and is not resubmitted.

An ingestion failure, including an archived creator discovered after the provider succeeded, leaves the execution `succeeded` and the synchronization `awaiting_ingestion`. A second resume does not increase the provider submission count.

## 12. Charge revision defect remediation

Phase 2B confirmed that `reviseSettledCharge` writes `actualUsd` before the budget-day update. If the day update fails, a retry with the old previous amount returns `charge_mismatch` and the ledger stays short.

`reviseSettledCharge` is unchanged. It still rejects an over-cap amount with `budget_restriction` before any write, which is the contract covered by the existing durable test. It was not called on the validation database.

The recoverable path is `applyChargeRevision`:

1. Insert one `ugc_charge_revisions` row keyed by `revisionKey`, storing the original amount, the revised amount, and the approved cap.
2. Update the execution only while `actualUsd` is still the original amount.
3. Mark the revision `execution_applied`.
4. Increment `settledUsd` and add the revision id to `appliedRevisionIds` in one budget-day update. A retry sees the id and does not increment again.
5. Mark the revision `completed`.

If the process stops after step 2, the next call with the same key continues at the ledger step and applies the difference once. Concurrent calls with the same key leave one revision and one ledger increase. A second key that still quotes the original amount returns `charge_mismatch`. A missing budget day returns `budget_missing`, leaves the revision recoverable, and does not create a day. When the revised amount is above `maxApprovedUsd`, the new path records the amount and sets `spendingRestricted`.

No content or account snapshot is created by a revision. This repair was not applied to the validation ledger or to Atlas. The unresolved $0.50 reservation is unchanged. Applying the repair to existing financial records still requires a separate owner approval.

## 13. Database models and indexes

New collections, created by tests on disposable databases only:

- `ugc_sync_policies`
- `ugc_synchronizations`
- `ugc_charge_revisions`

Indexes defined in `scripts/ensureUgcSyncIndexes.js`:

| Collection | Index | Purpose |
| --- | --- | --- |
| `ugc_sync_policies` | `ugc_sync_policies_account` unique on `accountId` | One policy per account |
| `ugc_sync_policies` | `ugc_sync_policies_due` on `enabled`, `nextEligibleAt` | Due-account selection |
| `ugc_synchronizations` | `ugc_synchronizations_active` unique on `accountId` while the status is active | One active synchronization |
| `ugc_synchronizations` | `ugc_synchronizations_history` on `accountId`, `createdAt` descending | History |
| `ugc_synchronizations` | `ugc_synchronizations_lease` on `status`, `claimExpiresAt` | Expired lease recovery |
| `ugc_charge_revisions` | `ugc_charge_revisions_key` unique on `revisionKey` | One revision identity |
| `ugc_charge_revisions` | `ugc_charge_revisions_recovery` on `executionId`, `status` | Recovery of an unfinished revision |

The script refuses a remote URI, does not drop indexes, and does not call `syncIndexes()`. It was not run against Atlas and was not run against `mongodb://127.0.0.1:27018/ugc_validation`. Those collections are absent there. Disposable dry-runs create the indexes through `prepareIndexes`.

## 14. Testing results

Disposable databases and fake transports only. `npm test` was not run because it loads the application `.env`.

| Suite | Result |
| --- | --- |
| `test/ugcSynchronization.test.js` | 13 passed |
| `test/ugcChargeRevision.test.js` | 3 passed |
| `test/ugcProviders.test.js` | 9 passed |
| `test/ugcDurableExecution.test.js` | 23 passed |
| `test/ugcLiveValidation.test.js` | 4 passed |
| `test/ugcIdentityReconcile.test.js` | 4 passed |
| `test/ugcCreatorManagement.test.js` | 9 passed |
| `test/ugcProfileUrl.test.js` | 3 passed |
| `test/ugcAdminFoundation.test.js` | 6 passed |
| `test/ugcContentPersistence.test.js` | 11 passed |
| `test/ugcIngestion.test.js` | 11 passed |

The synchronization tests cover mocked Instagram and YouTube sync, profile-only and content-only refresh, new content, a metric update with the older snapshot kept, an omitted item left in place, duplicate claims, cooldown, a disabled policy, an archived creator, an inactive account, spending and unknown-charge blocks, an invocation budget of zero, expired-lease recovery, a provider failure, partial Instagram success, ingestion failure without a second POST, and refusal of a live refresh.

The charge-revision tests cover an interruption between the execution write and the ledger write, a repeated and concurrent revision, a conflicting key, a missing budget day, an over-cap restriction, and the unchanged over-cap rejection of `reviseSettledCharge`. Snapshot counts stayed zero.

## 15. Existing validation data verification

Read only, with `autoIndex: false`, from `mongodb://127.0.0.1:27018/ugc_validation`. No synchronization, policy, or charge-revision collection exists there.

| Record | Count or state |
| --- | --- |
| Account metric snapshots | 2 |
| Instagram content | 5 |
| YouTube content | 5 |
| Content associations | 10 |
| Content metric snapshots | 10 |
| Completed ingestions | 3 |
| Instagram content ingestion attempts | 2, status `completed` |
| Instagram profile and YouTube ingestion attempts | 1 each, status `completed` |
| Instagram budget day `2026-11-30` | limit $1.00, reserved $0.50, settled $0.003233, spending not restricted |
| YouTube budget day `2026-11-30` | reserved $0, settled $0, consumed quota 3 |
| `validation-instagram-profile` | `failed`, reserved $0.10, `actualUsd` null, charge `unknown`, budget `unsettled` |
| `validation-instagram-content` | `failed`, reserved $0.40, `actualUsd` null, charge `unknown`, budget `unsettled` |
| Retry authorization `phase-1f2-instagram-retry` | `closed`, both remaining uses 0, reason `completed` |

No simulated observation was written to this database.

## 16. Actual API expenditure

**$0.** No external API was called. Additional out-of-pocket expenditure is ₹0.

An internal spending cap does not prove that a future live call would stay inside included credits. This phase did not purchase credits, enable billing, or upgrade a subscription.

## 17. Existing application impact

The live execution factories still throw `provider_execution_disabled` when both flags are `true`. `UGC_ENABLED` was not changed. No cron was registered and `vercel.json` was not edited. No admin execution endpoint and no frontend control were added.

The persistent validation database was read and left unchanged. Atlas was not contacted. The new indexes exist in the runbook and in disposable dry-runs only.

## 18. Outstanding production blockers

- Live synchronization is not authorized. Policies stay disabled unless a caller explicitly enables them, and no production caller does.
- The original $0.50 reservation is still unresolved. The two failed Instagram executions still have null charges and block another profile or content submission for that account.
- `reviseSettledCharge` still has the original gap. Use `applyChargeRevision` for a new correction. Do not apply either function to the existing ledger without a separate owner approval.
- The synchronization indexes are not on the persistent validation database and must not be applied to Atlas without approval.
- Instagram cannot page the full archive. YouTube refresh in this phase is one uploads page and does not use `search.list`.
- YouTube `quotaProject` remains `unverified`.
- Shorts classification remains unsupported. Collaborator still means an owner-id difference, not a verified roster.
- Saves, shares, and reposts remain unsupported.
- A trusted internal budget policy does not guarantee that a provider will not bill beyond included credits.
- Phase 0E remains blocked. Analytics and genre classification are not started.

## 19. Recommended next phase

Stop here. Do not activate live synchronization, register a cron job, enable a policy on the validation accounts, repair the existing ledger, or start Phase 3 without a separate owner approval.

A later approved phase can calculate growth and engagement from the snapshots already stored, counting each content id once. That work should not submit a provider request and should leave the unresolved $0.50 reserved.
