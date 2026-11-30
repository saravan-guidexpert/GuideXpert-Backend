# Phase 1D.1 — Execution safety hardening

Status: **CONDITIONAL PASS** for the offline execution engine. The confirmed financial, crash, duplicate, lease, and recovery defects below are fixed and covered by disposable-database tests. Live provider validation was not run. This is not production-ready.

Verification date: 30 November 2026.

No Apify, YouTube, or Gemini request was sent. No production or Atlas database was opened. No cron was registered. No execution route, frontend control, or environment flag was added. `.env` was not modified. `UGC_ENABLED` remains `false`. `UGC_PROVIDER_EXECUTION_ENABLED` is still absent from `.env`. `UGC_GEMINI_MODEL` remains `gemini-3.6-flash`. Actual API expenditure for this phase is **$0**.

## 1. Phase verdict

The engine can reserve the maximum approved charge, keep that reservation until a known settlement, and stop a second active execution of the same account operation. A crash at the tested boundaries leaves a retryable or quarantined record. A worker whose lease has moved on cannot submit again, overwrite the row, settle twice, or mark the execution complete. An externally supplied run id is stored only when the provider record names the expected Actor and profile URL and the caller ties that run to this execution and account.

Offline success does not authorize live spend. `createLiveExecutionEngine` still checks both flags and then throws `provider_execution_disabled`, including when both flags are exactly `true`.

## 2. Confirmed defects

Each item was present in the Phase 1D engine and is fixed in this phase.

1. Instagram reserved `estimatedUsd` (about $0.001193 for one profile) while `submitRun` sent `maxTotalChargeUsd` equal to `maxApprovedUsd` (up to $1). Concurrent work could pass a daily ledger that only counted the estimate.
2. Every reservation wrote `limitUsd` and `limitQuota` from the caller. A later execution with a larger argument raised the stored daily ceiling.
3. Settlement used the completion clock. A run reserved on one UTC day and finished on the next looked up the wrong budget day.
4. The known-charge update was not conditional, and completion was a separate write. A crash after the money move could leave the execution incomplete, and a later pass could move the money again. A stale worker could reach settlement without holding the lease.
5. Uniqueness covered only the idempotency key. A second key could submit the same account and operation while the first was still active.
6. The default lease was 30 seconds and the provider call had no shorter deadline. Recovery could quarantine a run while the original call was still in flight, and a late run id could still be stored.
7. `adopt_run` accepted any string. `getRun` did not return the Actor id or the target profile URL, so the engine could not prove the run belonged to this execution.
8. A local polling timeout was stored as an ordinary timeout. A failed dataset read could drop the path back to the caller without keeping the run id for another attempt. A YouTube timeout could be treated as a finished failure with no remaining quota.
9. Quota accounting read the day, computed a delta, and saved it. A crash between the day write and the execution write could count the same units twice on the next attempt.
10. After the settlement flag was saved, a failed day update still continued into completion. The execution could become terminal while the reservation stayed unrecorded.
11. The execution's consumed-quota field was written even when the day update failed, which made the next day update count the units again.
12. Recovery of a submit that died before a run id was stored changed the execution to `ambiguous_submission` and then updated the day. A crash between those two writes left no `settlementPending` flag for the next recovery to finish the unsettled mark.

## 3. Concerns that were not defects

- A crash after the execution row is created and before the budget update leaves `queued` with `budgetStatus: none` and no money held. The next submit reserves once. The reservation itself is idempotent when the execution id is already on the day.
- The Super Admin branch in `middleware/requireAdminSection.js` still calls `next()` when `req.admin.isSuperAdmin === true`. There is no execution route, and `createLiveExecutionEngine` does not read `isSuperAdmin`. The branch cannot skip the provider flags, the budget policy, or a future execution authorization check. The branch was not changed.
- `instagram_profile` and `instagram_content` are different operations. Both may be active for one account. The daily sum of maximum approved charges is the money guard.
- YouTube reserves the documented unit estimate (channel 1, uploads 2, metadata 3). The project quota remains `unverified`. The adapter does not call `search.list`. A successful metadata result has a known spend of $0. A timeout or thrown request keeps `actualUsd` null and does not record the remaining units as zero. Units already returned by an earlier call in the same execution stay consumed.
- Phase 0C did not retain a live Apify run body that contains `actId` or `actorId` together with `input.directUrls`. Adoption therefore stays unavailable until a real run object contains those fields. YouTube has no `inspectRun`.
- The disposable MongoDB server is not a replica set, so this phase uses conditional updates and lease tokens rather than multi-document transactions.
- `accountQuota` retries a conflicting day update twice and then returns `quota_conflict`. The reservation stays in place.
- Known settlement subtracts the stored reservation with `$inc`. The day balance can go negative if that stored amount is larger than the day's reserved total. The engine writes the same amount it reserved.
- Closing an ambiguous execution manually does not refund the reservation. The charge stays unknown.
- A provider that reports a charge above the submitted cap is stored as that actual amount. The next reservation sees the higher settled total and is refused once the approved ceiling is exhausted. The reported charge is not rewritten down to the cap and is not replaced with zero.
- The two WhatsApp configuration failures are pre-existing. See section 10.

## 4. Root causes

The budget day was treated as a cache of the latest caller's estimate and limit. The execution row, the provider call, and the ledger were separate writes with no shared pending flag. Identity of an in-flight operation was the client-supplied idempotency key. The lease expired on a clock that the provider call did not share. Manual recovery trusted the caller to name a run id.

## 5. Files changed

Created:

- `services/ugc/execution/policy.js`
- `docs/ugc/PHASE_01D1_EXECUTION_SAFETY_HARDENING.md`
- `docs/ugc/UGC_INDEX_RUNBOOK.md`

Modified:

- `models/UgcProviderExecution.js`
- `services/ugc/execution/budget.js`
- `services/ugc/execution/engine.js`
- `services/ugc/providers/instagram/adapter.js`
- `scripts/ensureUgcExecutionIndexes.js`
- `test/ugcDurableExecution.test.js`

Not modified: `.env`, routes, `server.js`, `vercel.json`, frontend files, `middleware/requireAdminSection.js`, the YouTube adapter, the live factories' refusal, and the WhatsApp credential validator.

## 6. Financial safety

`createBudgetPolicy` freezes `dailyLimitUsd` and `dailyQuotaUnits` and marks the source `caller`. The engine rejects a missing, negative, or non-finite limit. There is no built-in production allowance.

Three amounts stay separate on the execution:

- `estimatedUsd` is the planning figure. A profile estimate remains about $0.001193. It is not the hold.
- `reservedUsd` is `maxApprovedUsd`, the same cap sent as `maxTotalChargeUsd`. Instagram caps must be greater than 0 and at most 1, and at least the estimate.
- `actualUsd` is set only from a numeric provider usage total. A missing or failed charge stays null with `chargeState: unknown`.

The day update reserves with a conditional `findOneAndUpdate`. The filter requires `reservedUsd + settledUsd + new hold` to be within `min(stored limit, policy limit)`, and the same comparison for quota. The update increments the reservation and does not `$set` either limit, so a later caller cannot raise the ceiling. The insert path writes the limit once. A repeated reserve for the same execution id returns `already` and does not increment again.

`budgetDayKey` is the UTC day of the reservation. Settlement always uses that key. A run that finishes after midnight releases and settles the original day. The completion day is not given a budget row by that settlement.

A known numeric charge, including a YouTube success of $0, moves the reserved amount off the hold and adds the actual amount to `settledUsd` once. The execution id is added to `settledExecutionIds` in the same update. A second settlement finds that id and returns `already_settled` without moving money. An unknown charge adds the id to `unsettledExecutionIds` and leaves the reserved dollars where they are.

The approved ceiling is the sum of reserved and settled holds. It bounds new work. It does not cap a provider that ignores `maxTotalChargeUsd` and later reports a larger usage total.

## 7. Crash recovery

The sequence is:

1. Create the queued row. No money is held.
2. Reserve the maximum approved amount, then set `budgetStatus: reserved` and `budgetDayKey`.
3. Persist `submitting` and a lease, then call the provider.
4. Persist a new run id before any completion write. A test hook can stop the process after the provider returns and before that write.
5. Write `settlementPending` and `pendingStatus` while the lease is still held.
6. Apply the day ledger.
7. Clear the lease and set the terminal status.

If step 2 is reserved and the process stops before the execution update, the next submit sees the execution id on the day, skips a second increment, and finishes the execution update. If step 4 stops before the run id is stored, recovery marks `ambiguous_submission`, sets `settlementPending`, and does not submit again. The following recovery pass records the unsettled id and clears the pending flag. The reservation remains. If the provider returns a run id and the process stops after it is stored, recovery moves `submitting` to `submitted` and leaves the run id for polling. It does not submit again.

If step 5 is stored and step 6 or 7 does not finish, the row stays non-terminal with `settlementPending: true`. The next recovery claims an expired lease, applies the ledger again, and then completes `pendingStatus`. A day update that returns `budget_missing` does not complete the execution. `already_settled` is safe to complete because the money already moved once.

A dataset read that throws keeps the run id, returns the row to `submitted` or `running`, and sets a later `nextPollAt`. It does not settle.

These boundaries are covered in `test/ugcDurableExecution.test.js` by hooks that throw after reserve, after a run id is returned, and after the ledger write, plus the slow-call test. The hooks are a test seam. They are not an HTTP route.

## 8. Concurrency and leases

The partial index `ugc_executions_active_operation` allows one active row per account and operation. Active statuses are `queued`, `submitting`, `submitted`, `running`, and `ambiguous_submission`. A duplicate insert becomes `duplicate_operation`. The same idempotency key and the same intent still returns the existing row. A different payload for that key is `duplicate_execution`. `succeeded`, `failed`, `timed_out`, and `cancelled` leave the partial index, so a later refresh can start. `ambiguous_submission` stays in the index because the charge is unknown.

The default lease is 30 seconds. `requestTimeoutMs` defaults to the smaller of 20 seconds and one millisecond under the lease, and construction throws if the timeout is not shorter than the lease. The worker renews the lease, then races the provider call against that timeout. A local timeout becomes `ambiguous_submission` with an unknown charge. The in-flight response is ignored, including a run id that arrives after the race ends. The operation is not submitted again.

Every completion and settlement preparation uses `findOneAndUpdate` with the current lease token and status. A worker whose token no longer matches receives `stale_worker` and does not write. Poll claims are conditional on an empty or expired lease. A second poller is rejected. Recovery of an expired `submitted` or `running` lease clears the token so a later poll can claim it. It does not create a new provider run.

One `pollDue` call reads at most `pollBatchSize` rows (default 5). Each provider request inside it is bounded by `requestTimeoutMs`. The 15-minute poll window is measured from `submittedAt` across later invocations. One invocation does not sit for 15 minutes. A local window expiry records `timed_out`, keeps the charge unknown, and states that the provider may still be processing or charging. There is still no cron entry.

## 9. Ambiguous recovery

`resolveAmbiguous` with `adopt_run` requires an evidence object whose `executionId` and `accountId` match the row, then calls `inspectRun`. The run is adopted only when all of the following hold:

- `inspectRun` returns the same run id
- `actorId` equals the execution provider (`instagram-data-api/instagram-scraper`, from `actId` or `actorId`)
- `profileUrls` from `input.directUrls` or `options.input.directUrls` includes the account canonical URL stored on the execution

A bare string, a mismatched account, a missing Actor, or a missing profile URL returns `verification_unavailable` and writes nothing. Cancel and fail close the row without a new submission and without setting the charge to zero. The reservation stays until a known settlement exists.

Because a saved Phase 0C run body does not prove those fields, live adoption cannot be used yet. The engine will not invent them.

## 10. Test results

| Suite | Result |
| --- | --- |
| `test/ugcDurableExecution.test.js` | 16 passed |
| `test/ugcProviders.test.js` | 8 passed |
| `feasibility/instagram/normalize.test.js`, `feasibility/youtube/normalize.test.js`, `feasibility/gemini/feasibility.test.js` | 29 passed |
| `test/ugcAdminFoundation.test.js` | 6 passed |
| `test/ugcProfileUrl.test.js` | 3 passed |
| `test/ugcIdentityReconcile.test.js` | 4 passed |
| `test/ugcCreatorManagement.test.js` | 9 passed |
| `test/whatsapp*.test.js` and `test/wa*.test.js` | 145 passed, 2 failed |
| `test/integration/suites/*.test.js` | 27 passed |

The durable file covers the approved-cap reservation, the locked daily ceiling, UTC day settlement, crash recovery at the reserve, run-id, and ledger boundaries, active-operation duplicates, a later refresh, a slow provider call, stale-worker rejection, and evidence-based adoption. Live factory calls remain at zero fetches. A remote index URI is refused.

`npm test` was not run. That script executes every `test/*.test.js` file, including `test/supportEmailWebhook.test.js`, which imports `server.js` and therefore loads `.env`. `test/whatsappReminderJobHardening.test.js` imports `scripts/backfillWhatsAppReminderJobs.js`, and that script calls `dotenv.config()` on import. The unit suite finished in under a second and did not open a database connection. No Atlas, Apify, YouTube, or Gemini client was used. The integration harness uses an in-memory database and a stubbed WhatsApp send.

## 11. Existing regression failures

`test/whatsappConfigStatus.test.js` has two failures when run with the other WhatsApp unit tests:

- `ready when whatsapp, gupshup, and webhook secret configured`
- `ready in production without webhook secret when gupshup configured`

Both set `GUPSHUP_SOURCE=9199999999999` and `GUPSHUP_API_KEY=key`, then expect `ready === true`. `utils/gupshupCredentialValidation.js` lists `9199999999999` in `PLACEHOLDER_SOURCE_DIGITS`. `getGupshupCredentialIssues()` returns a placeholder issue, `isGupshupOutboundConfigured()` is false, and `getWhatsAppConfigStatus().ready` requires Gupshup to be configured. The third test in the file, which expects `ready === false` when webhook auth is required and the secret is absent, passes.

Phase 1D reported the same 145 passed and 2 failed. This phase did not change the validator, `utils/whatsappConfigStatus.js`, or the test. The credential check was left in place.

## 12. Database readiness

The required indexes and the local-only commands are in `docs/ugc/UGC_INDEX_RUNBOOK.md`. Disposable tests build them through local `autoIndex`. The ensure scripts were not executed against Atlas. Remote `autoIndex` remains off. Live execution should wait until those indexes have been applied to the approved database and verified by name.

## 13. Outstanding manual approvals

- Keep both UGC execution flags disabled until a separate owner approval.
- Accept or replace the existing Super Admin section bypass before `UGC_ENABLED` is turned on. This phase does not change that middleware.
- Approve the target database and run the index runbook there. This phase does not connect to Atlas.
- Approve a poll caller. `createPoller(engine).runOnce(workerId)` runs once and returns. `vercel.json` was not edited.
- Phase 0E remains blocked. Do not resume Gemini. The configured model stays `gemini-3.6-flash`.
- Do not adopt an Apify run id in production until a real run object contains the Actor id and `directUrls` for the target account.

Changing the Super Admin bypass, adding an execution route, registering cron, or enabling either flag needs an explicit owner decision. Those changes were not made.

## 14. Prerequisites for controlled live validation

Do not start live validation from this phase. A later, separately approved check would still need all of the following:

- Both flags set to the exact string `true` only for that check, then returned to off.
- The Super Admin bypass decision recorded.
- Creator, account, execution, and budget indexes verified on the approved database.
- A trusted budget policy passed by the caller, with a daily ceiling at least as large as the approved caps and with no default allowance added in code.
- One primary Actor profile read and one content read of at most 5 posts for `https://www.instagram.com/___venkat.__.32/`. The Phase 0C estimate is about $0.0033. The reservation must be the approved `maxTotalChargeUsd` cap, and that cap must stay within the daily ceiling. The fallback Actor stays disabled.
- One YouTube Data API metadata pass for `https://www.youtube.com/@adityamusic` (`UCNApqoVYJbYSrni4YsbXzyQ`): `channels.list`, `playlistItems.list`, and `videos.list`, 3 shared units, $0. No `search.list`. `/c/` URLs stay unresolved. Shorts stay unsupported.
- No Gemini request.
- No cron registration and no new admin button in that check.
- Ambiguous results left quarantined, with the reservation held, unless `inspectRun` proves the Actor and the profile URL.
- Spend confirmed from the provider usage total after settlement. A missing usage total stays unknown.

The live factories still throw before building a transport, so this list is a gate for a future phase. It is not an instruction to run one now.
