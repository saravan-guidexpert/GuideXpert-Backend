# Phase 1D — Durable provider execution

Status: **CONDITIONAL PASS** for the offline execution engine. Execution records, leases, polling, and budget reservations pass against mocked providers and a disposable database. Live provider validation was not run. This is not production-ready.

Verification date: 30 November 2026.

No Apify, YouTube, or Gemini request was sent. No production or Atlas database was opened. No cron was registered. No route or admin control can start a provider. `.env` was not modified. `UGC_ENABLED` remains `false`. `UGC_PROVIDER_EXECUTION_ENABLED` is still absent from `.env`. `UGC_GEMINI_MODEL` remains `gemini-3.6-flash`.

## 1. Executive summary

Instagram and YouTube work can now be stored as an execution before any simulated provider call. A second worker cannot claim the same active execution. A submit that ends without a provider run id becomes `ambiguous_submission` and is not sent again. The budget reservation stays in place when the charge is unknown. Polling is a single function call over due database rows, so it does not need a permanent in-process timer.

The live factories still refuse to run, including when both activation flags are exactly `true`.

## 2. Architecture and execution flow

The engine accepts the Phase 1C adapters. Tests inject those adapters with a fake transport. `createLiveExecutionEngine` checks the two flags and then throws `provider_execution_disabled` before building a transport.

```text
create queued record
  -> reserve daily budget
  -> claim lease and persist status submitting
  -> Instagram submitRun or YouTube adapter call
  -> persist provider run id when one is returned
  -> poll getRun until succeeded, failed, timed out, or the poll window ends
  -> read dataset items only after succeeded
  -> settle a reported charge, or leave the reservation when the charge is unknown
```

YouTube metadata finishes inside the same claimed step because the Data API calls are synchronous. A channel response is recorded before the uploads request. If the uploads request throws, the known channel quota stays consumed and the rest of the reservation stays open.

`createPoller(engine).runOnce(workerId)` calls `pollDue` once and returns. A later cron can call that function and exit. This phase does not add a `crons[]` entry and does not edit the existing schedules in `vercel.json`.

## 3. Files created and modified

Created:

- `models/UgcProviderExecution.js`
- `models/UgcBudgetDay.js`
- `services/ugc/execution/states.js`
- `services/ugc/execution/sanitize.js`
- `services/ugc/execution/budget.js`
- `services/ugc/execution/engine.js`
- `services/ugc/execution/poller.js`
- `services/ugc/execution/live.js`
- `scripts/ensureUgcExecutionIndexes.js`
- `test/ugcDurableExecution.test.js`
- `docs/ugc/PHASE_01D_DURABLE_PROVIDER_EXECUTION.md`

Not modified in this phase: routes, `server.js`, frontend files, `.env`, `.env.example`, `vercel.json`, the Phase 1C adapters' live factories, and the feasibility normalizers.

## 4. Database models and indexes

`ugc_provider_executions` stores the creator, account, platform, provider, operation, idempotency key, provider run id, status, attempt and poll counts, estimated and reserved and actual amounts, approved cap, estimated and consumed quota, `quotaProject: "unverified"`, lease token and expiry, next poll time, timestamps, a sanitized error, and the actor ids.

`ugc_budget_days` stores one row per UTC day and provider. It holds the caller-supplied limits, reserved and settled amounts, reserved and consumed quota, and the execution ids already reserved, settled, or left unsettled.

Indexes, also listed in `scripts/ensureUgcExecutionIndexes.js`:

| Name | Keys | Rule |
| --- | --- | --- |
| `ugc_executions_idempotency` | `idempotencyKey` | unique |
| `ugc_executions_poll` | `status`, `nextPollAt` | due polls |
| `ugc_executions_lease` | `status`, `leaseExpiresAt` | expired claims |
| `ugc_executions_provider_run` | `provider`, `providerRunId` | unique when the run id is a string |
| `ugc_executions_account` | `accountId`, `createdAt` | account history |
| `ugc_budget_days_provider` | `dayKey`, `provider` | unique |

The script refuses a remote URI, requires `UGC_INDEX_APPLY=1`, and requires `--database` to match the URI. It uses `createIndex` and does not call `syncIndexes`. It was not run against Atlas. Disposable tests build the same indexes because the memory server is local and `autoIndex` stays on.

## 5. Execution state machine

States: `queued`, `submitting`, `submitted`, `running`, `succeeded`, `failed`, `timed_out`, `ambiguous_submission`, `cancelled`.

Allowed moves:

| From | To |
| --- | --- |
| `queued` | `submitting`, `failed`, `cancelled` |
| `submitting` | `submitted`, `running`, `succeeded`, `failed`, `timed_out`, `ambiguous_submission` |
| `submitted` | `running`, `succeeded`, `failed`, `timed_out`, `ambiguous_submission` |
| `running` | `running`, `succeeded`, `failed`, `timed_out` |

`succeeded`, `failed`, `timed_out`, and `cancelled` have no outbound move. `ambiguous_submission` can move only through manual resolution, to `submitted`, `failed`, or `cancelled`. Manual resolution does not call `submitRun`. Adopting a run requires a string provider run id that was found outside the automatic path.

The intent row is written with status `submitting` before the adapter is called.

## 6. Idempotency and concurrency

The idempotency key is unique. The same key and the same operation, account, profile URL, cap, and result limit return the existing row. A different payload is `duplicate_execution`.

Submission claims with one `findOneAndUpdate` from `queued` and `reserved` to `submitting`, and stores a lease token. A second worker gets no document and does not call the provider. Later writes include that lease token. A worker whose token no longer matches receives `stale_worker` and does not change the row.

Polling claims due `submitted` or `running` rows whose lease is empty or expired. An unexpired lease is left untouched. `recoverInterrupted` turns an expired `submitting` row without a run id into `ambiguous_submission`. If the run id was stored first, recovery moves that row to `submitted` and does not submit again. Expired poll leases are cleared so another worker can continue the same run.

## 7. Polling and recovery

`pollDue` reads a bounded batch. The default batch is 5, the default interval is 20 seconds, backoff doubles up to 2 minutes, and the default poll window is 15 minutes. Tests use shorter values. A provider `retryAfterMs` on `rate_limited` is honored when it is longer than the backoff. Past the poll window, the execution becomes `timed_out` and is not resubmitted.

Dataset items are requested only after a succeeded run. A dataset read that fails leaves the run id stored and schedules another poll.

The default lease is 30 seconds so one invocation can finish inside the existing serverless time limit. Nothing in this phase starts `setInterval` or a production cron.

## 8. Budget and quota accounting

The engine requires `dailyLimitUsd` and `dailyQuotaUnits` from its caller. There is no default production approval and no new flag that authorizes spend.

Reservation is one conditional update: reserved plus settled plus the new estimate must fit both limits, and the execution id is added once. A second attempt for the same id does not reserve twice. A concurrent attempt that would pass the limit is rejected and the execution is marked `failed` with `budget_restriction` before a provider call.

A numeric provider charge is settled and removed from the reserved amount. The same execution id cannot be settled twice. A missing charge stays reserved, `actualUsd` stays null, and `chargeState` stays `unknown`. A failed or ambiguous run is not recorded as `$0`.

YouTube success records `actualUsd: 0` because the completed adapter result has no usage fee. `quotaProject` stays `unverified`. A thrown YouTube call after the channel response keeps the channel units as consumed and leaves the remaining quota reserved. The adapter source used by this phase still has no `search.list` call. The execution modules do not contain `search.list`.

Instagram estimates reuse `estimateInstagramUsd`: `$0.0005` plus `$0.000693` for a profile, or `$0.0005` plus `$0.000308` per post. The approved cap must cover the estimate and must be greater than 0 and at most 1, matching the Phase 1C adapter.

## 9. Ambiguous submission

A timeout, a missing run id, or a process stop after `submitting` and before a run id is `ambiguous_submission`. The attempt count stays 1. The adapter is not called again. The reservation remains. Manual resolution can attach a run id that was discovered separately, or close the row as failed or cancelled. Closing it still does not treat the charge as zero. An unknown provider run is not described as recoverable.

The Instagram fallback Actor is not constructed by the engine.

## 10. Security findings

Both flags stay off. Super Admin still passes `requireAdminSection` for every registered section. That existing bypass cannot start a provider, because this phase adds no execution route and no admin button. The flags are not waived for Super Admin.

Stored errors drop bearer values, `key=` and `token=` query values, URLs, and any secret string supplied to the engine. Normalized results are stored. Raw provider bodies are not. The live engine does not read or log credentials because it returns before building a request.

## 11. Tests executed and results

| Suite | Result |
| --- | --- |
| `test/ugcDurableExecution.test.js` | 11 passed |
| Instagram, YouTube, and Gemini feasibility | 29 passed |
| Phase 1A foundation | 6 passed |
| Profile URLs | 3 passed |
| Phase 1C provider adapters | 8 passed |
| Phase 1C identity reconciliation | 4 passed |
| Phase 1B creator management | 9 passed |
| WhatsApp and reminder unit tests `test/whatsapp*.test.js` and `test/wa*.test.js` | 145 passed, 2 failed |
| WhatsApp integration suites | 27 passed |

The durable tests cover record creation, valid and invalid transitions, duplicate keys, concurrent submit, an active lease, lease recovery, a stale worker, a polled Instagram success, a failed poll with an unknown charge, ambiguous submit without a second post, restart before a run id, YouTube quota and partial failure, concurrent budget limits, duplicate settlement, credential redaction, disabled live execution, and remote index refusal.

The two WhatsApp failures are in `test/whatsappConfigStatus.test.js`. They fail when that file is run by itself. The fixture uses sender `9199999999999` and API key `key`. Existing `getGupshupCredentialIssues` treats that sender as a placeholder, so `ready` is false. Phase 1D did not change that helper or that test.

`npm test` also runs every other file in `test/*.test.js`, including support-email tests. One of those imports `server.js`, which loads `.env`. That broader set was not run. No test in the suites above was pointed at Atlas, Apify, YouTube, or Gemini. The integration harness uses an in-memory database and a stubbed WhatsApp send.

## 12. Actual API expenditure

**$0.**

## 13. Existing application impact

Creator management, the disabled UGC status payload, and the Phase 1C adapters behave as before. No frontend screen was added. No existing cron was edited. WhatsApp reminder leasing was used as the pattern and was not modified.

## 14. Outstanding blockers and manual actions

Live validation is still pending. The execution indexes are not applied on Atlas. The super-admin section bypass still needs a separate owner decision before `UGC_ENABLED` is turned on. Phase 0E remains blocked. There is still no production poll invocation. An ambiguous run cannot be matched to an unknown provider id from this database alone.

The daily limits exist only as arguments to the offline engine. They are not an approval to spend.

## 15. Recommended next phase

Do not register a cron and do not add an admin Sync or Verify control until that work is explicitly requested. The next approved step can call this engine for the single Instagram profile and five posts, and the one YouTube metadata pass, described in `PHASE_01C_PROVIDER_ADAPTERS.md`. That still requires a separate spend and quota approval. This phase does not start that work.

## 16. Verdict

Conditional pass for offline durable execution. Concurrent claims, ambiguous quarantine, persistent reservations, and mocked polling passed. Live integration was not validated. Do not enable the flags and do not call the providers from this result.
