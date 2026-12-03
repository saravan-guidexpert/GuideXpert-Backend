# Phase 6E — Automatic Instagram synchronization

Phase 6E prepares recurring Instagram synchronization on the existing authorization, durable dispatcher, and Vercel cron route. It does not activate production, register the cron entries, or issue the recurring pilot.

Automatic synchronization is not live.

## Architecture

The browser still cannot submit a provider run. A confirmed manual operation and a scheduled occurrence both become durable records. `/api/cron/ugc-dispatch` advances those records through the Phase 6D.1 execution path: claim, financial preflight, one submission, polling, dataset retrieval, ingestion, and final settlement.

`/api/cron/ugc-schedule` does not call a provider. It reserves at most one due Instagram occurrence per account:

1. The account is verified and the policy is enabled and not paused.
2. An active recurring authorization matches the account, provider, interval, expiry, and remaining allowance.
3. Historical unresolved exposure matches the authorization exactly.
4. Trusted financial preflight passes.
5. No manual or scheduled synchronization is already active.
6. The policy slot is claimed atomically and its next eligible time moves forward by at least 24 hours.
7. One operation and one synchronization are created with the occurrence key `scheduled:<authorization key>:<slot>`.
8. Profile and content allowance are consumed and the occurrence is bound exclusively.

A repeated cron delivery finds the same key or a future eligibility time and does not create another operation. A missed window creates one occurrence, not a backlog.

The dispatcher keeps the 20-second invocation budget. A running Actor is resumed from its stored execution. A timeout, ambiguous submission, or rejected response does not create a second provider run. Pausing or revoking the authorization blocks a new submission. An Actor run that was already submitted can still be polled, ingested, and settled.

## Authorization

Recurring authorizations use the same operational authorization collection as one-time grants. A recurring record stores the approving administrator, account, provider, scopes, 24-hour minimum interval, occurrence limit, per-stage caps, cumulative exposure, historical exposure, start, expiry, revocation, remaining uses, and audit history.

Each occurrence has its own binding. Completed one-time authorizations stay closed. An enabled policy never authorizes expenditure by itself. The browser cannot consume a recurring authorization.

The proposed pilot is not issued. `proposedRecurringPilot()` returns `issued: false`. It describes `___venkat.__.32` (`44314487500`), three full synchronizations, a 24-hour interval, a seven-day expiry, five content items, a $0.10 profile cap, a $0.40 content cap, a $0.50 per-sync cap, a $1.50 cumulative new cap, and the preserved $0.50 historical exposure. The historical estimate for three full synchronizations is $0.009699. That estimate is not a guaranteed charge. Paid expenditure remains ₹0. There is no fallback and no automatic resubmission.

## Historical exposure

These executions stay unresolved and were not modified:

- `6b0d9c7f6485dc04190f76d1` — reserved $0.10, charge unknown
- `6b0d9c7f6485dc04190f76d5` — reserved $0.40, charge unknown

A recurring authorization must name that set and the $0.50 total before a new submission. A changed set or amount blocks the occurrence.

## Financial protection

Every new provider submission reads a fresh preflight. The scheduler and dispatcher fail closed when that preflight is missing. The browser body is ignored. Required evidence is the free plan, no paid overage, the expected provider account, a usage ceiling equal to included credit, pay-per-event pricing, a provider-side charge cap, the account authorization, concurrent reservations, historical exposure, and remaining recurring allowance.

Per synchronization the caps stay $0.10, $0.40, and $0.50 combined. The daily account and provider caps stay $0.50. The recurring cumulative cap is the occurrence count multiplied by $0.50. The observed remaining-credit figure from Phase 6D.1 is not reused as a current balance.

## Scheduling configuration

`vercel.json` was not changed. Existing cron jobs stay as they are. The proposed addition, kept only in this document, is:

```json
[
  {
    "path": "/api/cron/ugc-schedule",
    "schedule": "15 2 * * *"
  },
  {
    "path": "/api/cron/ugc-dispatch",
    "schedule": "*/5 * * * *"
  }
]
```

`15 2 * * *` is 02:15 UTC, which is 07:45 Asia/Kolkata. That daily trigger is the original Phase 6E proposal and stays the historical record for the unissued 24-hour pilot `phase-6e-instagram-recurring-pilot`. It was not applied to `vercel.json`. New policy does not reuse that 24-hour slot. Twice daily at 06:00 and 16:00 Asia/Kolkata is specified in `docs/ugc/PHASE_06E2_HISTORICAL_PERFORMANCE_ANALYTICS.md`, with a separate proposed cron of `30 0,10 * * *` plus the same five-minute dispatcher. Existing 24-hour and cadence-less authorizations keep their interval, occurrence allowance, and financial limits.

The current deployment already registers eight jobs every minute and one job every 15 minutes. Over 30 days that is about 348,480 invocations before any UGC job. The proposed dispatcher adds 8,640 invocations and the scheduler adds 30. That is about 2.5 percent of the existing cron volume. The function limit in `vercel.json` is 60 seconds. A no-work schedule or dispatch exits on an indexed query. In the isolated test, a schedule call with nothing due finished in under one second and made no provider request. The dispatcher budget is 20 seconds, so a five-minute cadence can resume a long Actor run without holding the function open for the whole run.

The five-minute cadence fits the existing plan because the project already runs per-minute jobs. If invocation usage becomes tight, the dispatcher schedule can move to every 15 minutes without a code change. Leases and idempotency keys keep the same run.

## Production gate

Local execution remains local-only. Scheduled production execution requires all of the following, and none of them are set:

- `VERCEL` or `VERCEL_ENV`
- `UGC_ENABLED=true`
- `UGC_SCHEDULER_ENABLED=true` or `UGC_DISPATCHER_ENABLED=true` for the matching route
- `UGC_SCHEDULED_PRODUCTION=approved`
- `UGC_PROVIDER_EXECUTION_ENABLED=true`
- `UGC_PRODUCTION_DB_HOST` and `UGC_PRODUCTION_DB_NAME` matching the connected database
- `UGC_ATLAS_EXECUTION_ACK=owner-approved` when the host is Atlas
- `UGC_SCHEDULED_PRODUCTION_LIVE=true` before a provider preflight is read

`UGC_EMERGENCY_PAUSE=true` stops new scheduling and dispatch before any database reservation. Missing evidence returns a 403 and `providerRequests: 0`. Simulation mode is `UGC_SCHEDULED_SIMULATION=fixture` and is refused on Vercel, on Atlas, and on the `ugc_validation` database. Deployment does not turn these flags on.

The browser schedule route also refuses unless local execution is active. Saving a policy still reports `executionAvailable: false`.

## Tests

Disposable databases and mocked providers only. No live Actor submission.

| Check | Result |
| --- | --- |
| `test/ugcScheduledSynchronization.test.js` | 6 passed |
| `test/ugcOperationBinding.test.js` | 9 passed |
| `test/ugcOperationalControls.test.js` | 6 passed |
| `test/ugcSynchronization.test.js` | 13 passed |
| `test/ugcLocalAdminOperations.test.js` | 5 passed |
| `test/ugcProductionSafety.test.js` | 11 passed |
| Frontend operations page | 9 passed |

The scheduled suite covers repeated and concurrent cron delivery, a missed window, expiry, revocation, pause, manual conflict, changed and missing historical exposure, exhausted credit, a stale lease, ambiguous submission, browser financial input, one-time authorization reuse, and the production gate. The mocked multi-day run created separate occurrences, submitted one profile and one content run per occurrence, ingested a fixture observation, and left the historical $0.50 reservation unchanged.

## Preserved validation data

The persistent `ugc_validation` database was read after implementation and was not written by this phase. Counts are split by platform where the collection itself is shared.

| Record | Instagram | YouTube | Collection-wide |
| --- | --- | --- | --- |
| Accounts | 1 | 1 | 2 |
| Account metric snapshots | 3 | 1 | 4 |
| Content items | 5 | 5 | 10 |
| Content metric snapshots | 15 | 5 | 20 |

Both historical executions still have `actualUsd` null, charge state unknown, and budget status unsettled. No recurring authorization is stored. Phase 6D.1 observations remain.

## Workspace

The Creators, Synchronization, and Settings pages show automatic synchronization as inactive until a recurring authorization exists. A fixture handle is labelled as a fixture and is not presented as production execution. Pause and resume stay disabled without schedule permission. Financial amounts stay withheld unless the administrator has the finance permission.

## Rollback

`vercel.json` has no UGC cron entry, so there is no scheduled job to disable. Unset `UGC_SCHEDULER_ENABLED`, `UGC_DISPATCHER_ENABLED`, `UGC_SCHEDULED_PRODUCTION`, `UGC_SCHEDULED_PRODUCTION_LIVE`, and `UGC_SCHEDULED_SIMULATION`. Set `UGC_EMERGENCY_PAUSE=true` to fail closed immediately. Do not delete authorization, execution, or snapshot records. Reverting the application change removes the route behavior. Existing GuideXpert cron jobs are untouched.

## Activation boundary

Do not activate from this phase. The owner must separately approve all of the following before any recurring run:

1. Issue `phase-6e-instagram-recurring-pilot` for administrator `6b10fbcb92d8aa236923a91e` and account `6b0d9c7f6485dc04190f76c8`, with the historical execution ids and $0.50 amount stored on the authorization.
2. Confirm the administrator still holds `request_synchronization` and `manage_schedules`.
3. Add the two cron entries above to the backend Vercel project.
4. Set the production flags listed in the production gate, including the Atlas acknowledgement, only for the intended database.
5. Watch the first reserved occurrence through ingestion and settlement before allowing the remaining two.

Until that approval, the 24-hour pilot stays unissued and both cron routes remain inactive. Do not convert that pilot into twice daily. The later unissued preparation is `phase-6e2-instagram-twice-daily-pilot`, documented in Phase 6E.2. It was not written to `ugc_validation`.
