# Phase 6C — Operational admin controls and automated synchronization

Updated: 3 December 2026.

Local verdict: **PASS OFFLINE**.

Manual workflows, permissions, financial checks, charge settlement, and scheduler eligibility pass on disposable databases and mocked providers. Production execution remains disabled. No Actor run was submitted. Additional expenditure is ₹0. This is not production activation.

## Architecture

The existing execution engine, ingestion services, and budget ledger stay in place. Phase 6C adds a separate operational authorization record, operator grants, a request identity, and a scheduler gate. It does not replace the Phase 6B.5 authorization and it does not reopen it.

An HTTP request still returns before any provider call. The production operations routes continue to answer `live_execution_disabled`. Fixture tests call the same durable runner with a mock engine, and a repeated request key returns the stored attempt instead of starting another one.

## Administrator permissions

UGC section access still allows analytics and creator management. These actions are denied unless a grant records them:

- Verify accounts.
- Request synchronization.
- Manage schedules.
- View financial information.
- Approve bounded provider execution.
- Manage privacy and deletion requests.

A Super Admin does not receive those grants automatically. A grant sets `providerSubmission` and `bypassesLimits` to false. Feature flags, provider restrictions, financial ceilings, and approval requirements still apply. The shared Admin schema was not changed. Grants live in `ugc_operator_grants`.

Financial amounts stay off the operations responses unless a later response is explicitly built for `view_financials`. The settings page withholds balances.

## Manual synchronization

The service accepts verify, initial collection, profile refresh, content refresh, and full synchronization. Each request needs a unique request key. The same key, including a concurrent duplicate, does not create a second Actor submission. The request returns the synchronization record. It does not hold an HTTP connection open for a live Actor lifecycle.

YouTube requests return `youtube_operational_restricted`. An unverified account returns `identity_unverified` before a provider call. Live input returns `provider_execution_disabled`.

The workspace buttons for those actions are disabled and explain why. They do not call the provider.

## Authorization lifecycle

`ugc_operational_authorizations` is account-specific and provider-specific. A record carries the allowed operations, a maximum of five content items, profile and content execution counts, a maximum exposure, an expiry, the issuing administrator, and an audit trail. Scope is single-use or recurring. Recurring scope requires an interval of at least 24 hours.

Consumption is an atomic decrement. When both remaining counts reach zero, the record becomes `consumed`. Expired and revoked records stay closed. Issuing the same key again returns the existing record and does not change a closed status.

`phase-6b5-instagram-operational` and `phase-1f2-instagram-retry` are refused. The Phase 6B.5 collection was not rewritten.

## Financial protections

Limits are server-side defaults, not the previously observed remaining balance:

| Limit | Default |
| --- | ---: |
| One operation | $0.40 |
| One account per day | $0.50 |
| One provider per day | $0.50 |
| Monthly included-credit ceiling | $5.00 |
| Concurrent executions | 1 |
| Remaining included-credit buffer | $1.00 |

Before a future submission the caller must supply the provider account id, a Free-plan snapshot whose ceiling equals included credits, `PAY_PER_EVENT` pricing, the historical unresolved exposure, and the current reservations. Missing evidence fails closed. The check adds unresolved exposure, reservations, the requested charge, and the buffer. It does not store `$4.996713`.

The November 30 reservation remains outside this phase. No historical budget row was updated.

## Final charge settlement

A poll amount is provisional. A succeeded run with a finite usage total is finalized. A missing amount stays unknown. Account-wide platform usage is reported separately and is not written as the Actor charge.

`settleFinalCharge` reuses `applyChargeRevision`. The same revision key is idempotent. A running poll does not submit another Actor. The two historical execution ids are refused before any revision is written.

## Scheduler

An enabled synchronization policy is not enough for the authorized scheduler. A due account also needs an active recurring authorization for that account, a 24-hour or longer interval, an unexpired window, and a passing financial snapshot. YouTube policies are refused. A missing preflight stops the batch before submission. The existing Phase 2 scheduler function remains available for its fixture tests and is not registered as a cron.

The prepared route is `GET` and `POST /api/cron/ugc-scheduler`. It uses the existing cron secret. While `UGC_SCHEDULER_ENABLED` is not exactly `true`, the route returns `scheduler_not_activated`. When that flag is set, the route still returns `provider_execution_disabled` and does not submit a provider run. A future activated run must keep using database leases, a bounded batch, and an invocation shorter than the 60-second function limit. Actor submission, polling, dataset retrieval, ingestion, and settlement stay separate recoverable stages.

## Proposed Vercel configuration

Do not apply this during Phase 6C. It is the proposed addition to the existing `crons` array after a separate activation approval:

```json
{
  "path": "/api/cron/ugc-scheduler",
  "schedule": "15 2 * * *"
}
```

`15 2 * * *` is a daily 02:15 UTC pass, matching the 24-hour initial interval. `vercel.json` was not edited. Existing cron jobs were not changed. The route is present in code and is not scheduled.

## Frontend

`/ugc/admin/sync` shows the disabled manual actions, the completed Instagram history, and the YouTube restriction. `/ugc/admin/settings` states that automatic synchronization is prepared and not activated, and it does not show a balance or a credential. `/ugc/admin/creators` states that verification and collection are unavailable from that page. The directory still shows the stored creators.

Screenshots:

- `docs/ugc/screenshots/phase-06c/synchronization.png`
- `docs/ugc/screenshots/phase-06c/settings.png`
- `docs/ugc/screenshots/phase-06c/creators.png`

The local preview was not restarted and was not given a write path.

## Tests

Disposable databases and mocks. No Apify, YouTube, or Gemini call.

| Suite | Result |
| --- | --- |
| `test/ugcOperationalControls.test.js` | 6 passed. Permissions, authorization lifecycle, financial failure, settlement, onboarding, duplicates, and scheduler gates. |
| Operations, synchronization, ingestion, analytics, durable execution, charge revision, reconciliation, and the Phase 6B.5 authorization suite | 80 passed. |
| Frontend UGC UI | 30 passed. |
| Frontend production build | Passed in 4.39s. |

## Preservation

The validation database was not written. The closed Phase 6B.5 authorization, the closed Phase 1F.2 retry, the November 30 $0.50 reservation, the November 30 settled $0.003233, and the December 2 settled $0.003233 were not revised. The YouTube lock remains completed. The Gemini lock remains stopped. `.env` was not modified.

## Production activation requirements

1. Keep `UGC_SCHEDULER_ENABLED` unset until a separate written approval names the accounts, frequency, expiry, and budget.
2. Review and then add the proposed cron entry. Do not add it before that approval.
3. Issue a new operational authorization. Do not reuse the closed Phase 6B.5 key.
4. Confirm a fresh Free-plan preflight at execution time. Do not reuse a stored remaining balance.
5. Leave YouTube synchronization, derived YouTube analytics, retention cleanup, and Gemini classification disabled.
6. Do not run the Phase 6B.5 command again.

## Next owner actions

Approve or reject the proposed daily cron after reviewing the accounts and the budget. Grant operational permissions only to the administrators who should request synchronization. Do not treat this offline pass as permission to submit another Actor.
