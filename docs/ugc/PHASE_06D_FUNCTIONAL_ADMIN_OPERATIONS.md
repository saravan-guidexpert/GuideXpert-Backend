# Phase 6D — Functional Instagram admin operations and local activation

Updated: 3 December 2026.

Phase 6D.1 verdict: **PASS**. The replacement synchronization completed. Phase 6E has not started.

## Phase 6D.1 completed lifecycle

Database: Atlas `ugc_validation` via `MONGODB_URI` only. The cancelled operation stayed cancelled: request `6b110a21490f74fc9e0b0311`, synchronization `6b110a21490f74fc9e0b0313`, reason `authorization_missing_historical_exposure`.

The one executable replacement was request `6b110f089b3c18da2cffaf39` and synchronization `6b110f089b3c18da2cffaf3b`. Authorization `phase-6d-local-ui-replacement-01` (`6b110e9632289393d6d05a84`) was bound only to that operation. It stored historical exposure for `6b0d9c7f6485dc04190f76d1` ($0.10 reserved, charge unknown, `actualUsd` null, no run id, unsettled) and `6b0d9c7f6485dc04190f76d5` ($0.40, same state), total $0.50. Those rows were not modified. The accepting administrator `6b10fbcb92d8aa236923a91e` is not a Super Admin and held `request_synchronization` before acceptance.

The dispatcher `node scripts/ugcLocalDispatch.js --dispatch --approve phase-6d-local-ui` advanced only that synchronization. Each new submission reread the Apify preflight and required `PAY_PER_EVENT`. The first invocation returned `awaiting_provider` because the invocation budget ended while the content run was still going. The same command was repeated once and completed the same operation. No second run, authorization, YouTube call, Gemini call, or cron registration was made. `UGC_PROVIDER_EXECUTION_ENABLED` stayed unset.

| Stage | Execution | Actor run | Final charge |
| --- | --- | --- | --- |
| Profile | `6b1110b5a976c41bf3d58f40` | `1Ohbx5jXgdpM0qzlS` | $0.001193 |
| Content | `6b1110bea976c41bf3d6af65` | `MokI5VWyC7lg9Lth0` | $0.00204 |

The profile run first settled the provisional $0.0005 start fee. `settleFinalCharge` then recorded the provider's final $0.001193 once, with no new submission. The 3 December budget day settled $0.003233 and holds no reservation. Apify remained on the free plan, not paying, with the usage ceiling equal to the $5 included credits. Platform usage moved from $0.003352 to $0.006595. Remaining included credit moved from $4.996648 to $4.993405. Paid spend stayed ₹0.

The replacement authorization is consumed with close reason `completed`, and both stages are submitted. The historical $0.50 reservation is unchanged. The prior observations were kept: 3 account snapshots and 15 content snapshots.

Previous observation (2 December 2026, 18:41 UTC) versus the new observation (3 December 2026, 06:48 UTC): followers 642 to 642 (0, 0%), following 395 to 395 (0, 0%), provider-reported posts 10 to 10, collected items 5 to 5. All five items were already known. Likes stayed 854 (average 170.8) and comments stayed 24 (average 4.8). The one reel with views moved from 14,892 to 14,893. The other four items have no view count. Follower-based engagement uses 642 as the denominator: the aggregate ratio is 136.76% and the mean of the five item rates is 27.35%. View-based engagement uses only the reel, (432 likes + 10 comments) / 14,893, which is 2.97%. Five of ten posts is partial coverage, not a long-term trend. No demographics, reach, impressions, or genres were added.

The synchronization page now keeps the latest successful time when a later attempt is cancelled or failed, disables manual operations while a server synchronization is active, labels accepted, pending, running, completed, failed, and cancelled separately, and shows the server operation instead of a stale browser wait. After a running operation reaches a terminal status it refetches history and account analytics, within a 20-attempt poll. Financial amounts stay withheld for this administrator. The signed-in page showed last synchronization 3 Dec 2026, 12:18 pm, followers 642, 5 of 10 collected, the completed run, and the cancelled attempt with `authorization_missing_historical_exposure`. No confirmation button was clicked.

Screenshots from the running workspace:

- `/var/folders/wb/4dzgl2_d7l51fwtyjt166t940000gn/T/cursor/screenshots/phase-6d1-instagram-analytics.png`
- `/var/folders/wb/4dzgl2_d7l51fwtyjt166t940000gn/T/cursor/screenshots/phase-6d1-execution-history.png`
- `/var/folders/wb/4dzgl2_d7l51fwtyjt166t940000gn/T/cursor/screenshots/phase-6d1-last-successful-sync.png`

Regression, one file at a time, on disposable databases: operation binding 9 passed, local admin operations 5 passed, synchronization 13 passed, Instagram authorization 12 passed, ingestion 11 passed, analytics 7 passed, operational controls 6 passed. Frontend operations UI tests: 7 passed. Production Vite build passed in 4.80s.

## Remaining limits

- Production provider execution stays disabled. `UGC_PROVIDER_EXECUTION_ENABLED` is not set.
- Neither schedule nor dispatch cron is registered. The account policy's next eligible time moved through the existing completion bookkeeping; that is not an activated scheduler.
- The historical $0.50 reservation remains unresolved.
- The replacement authorization is consumed. Another synchronization needs a new authorization. Do not reopen `phase-6b5-instagram-operational` or `phase-1f2-instagram-retry`.
- YouTube ingestion, derived analytics, and extended retention stay restricted. Gemini classification stays blocked.
- Phase 6E and automatic synchronization have not started.

The preparation record below is the earlier local-activation pass. It is not the 6D.1 result.

Local verdict at preparation: **PASS, LOCAL ACTIVATION PREPARED**.

The existing Instagram execution path and the Phase 6C controls now connect through one authenticated local workflow. An accepted request returns an operation identity before any provider call. A separate dispatcher advances an already authorized durable operation. Production execution stays disabled. No Actor run was submitted. Additional expenditure is ₹0. The one-time authorization for `___venkat.__.32` was planned and was not issued.

## Functional workflow

An administrator signs in with a real admin session. The preview token is refused. The operations page enables an action only when local activation is on, the administrator holds the matching grant, and that account has an active authorization.

The confirmation dialog sends one request body: `{ requestKey }`. Browser credit, plan, pricing, limits, approval text, and reservation amounts are ignored. The server reads its own preflight, checks the Free-plan protections and the supported Actor pricing model, and counts the historical unresolved $0.50 toward exposure for platform account `44314487500`.

`POST` returns `202` with `accepted`, `requestKey`, `synchronizationId`, and `executionId: null`. It does not hold the HTTP request open for the Actor. The same request key returns the existing attempt. A second dispatch after completion does not submit again.

Progress is `GET /api/admin/ugc/operations/requests/:requestKey`. Financial amounts stay withheld unless the administrator has `view_financials`.

## Local activation

Local execution is available only when `UGC_LOCAL_EXECUTION` is exactly `local`, the process is not on Vercel, and `UGC_PROVIDER_EXECUTION_ENABLED` is not `true`. The default process environment does not set `UGC_LOCAL_EXECUTION`, so the existing operations routes still return `live_execution_disabled`.

The preview server on `http://127.0.0.1:5099` stays read-only. The preview UI on `http://127.0.0.1:5179/ugc/admin` still uses the preview token and cannot write.

The fixture workspace used for the screenshots is a disposable memory database. It is not `ugc_validation`.

- Fixture UI: `http://127.0.0.1:5181/ugc/admin`
- Fixture API: `http://127.0.0.1:5107`
- Signed-in label: Fixture operator
- Account shown: `fixture.sample`, platform id `1000000000000000888`

## Permission grants

Grants live in `ugc_operator_grants`. A UGC section or Super Admin role does not grant them.

| Grant | Use |
| --- | --- |
| `request_synchronization` | Initial collection, profile refresh, content refresh, and full synchronization. |
| `verify_accounts` | Identity verification for an account that is not already verified. |
| `view_financials` | Include financial amounts in a progress response. Without it, amounts stay withheld. |

`providerSubmission` and `bypassesLimits` stay false.

## Planned authorization

Key `phase-6d-instagram-local-ui`. Account `6b0d9c7f6485dc04190f76c8`. Creator `6b0d9c7f6485dc04190f76c6`. Handle `___venkat.__.32`. Platform account `44314487500`.

One profile run, one content run, five content items. Profile cap $0.10, content cap $0.40, combined new cap $0.50. Prior exposure $0.50. Single-use. Expires 24 hours after issue. No fallback. No automatic resubmission. Paid expenditure ₹0.

`node scripts/ugcLocalInstagramAuthorization.js` without flags prints the plan and does not connect. It was not issued.

## Scheduler and dispatcher

Scheduling and recovery are separate.

- `GET` and `POST /api/cron/ugc-schedule` lists eligible accounts. `UGC_SCHEDULER_ENABLED` is not set, so the route returns `scheduler_not_activated`.
- `GET` and `POST /api/cron/ugc-dispatch` advances already authorized durable operations through submission, polling, dataset retrieval, ingestion, and settlement. `UGC_DISPATCHER_ENABLED` is not set, so the route returns `dispatcher_not_activated` and `providerRequests: 0`.

Neither route is in `vercel.json`. Recurring collection still needs a separate approval of account scope, frequency, financial limits, and expiry.

## Tests

Disposable databases and fake transports. No Apify, YouTube, or Gemini call.

| Suite | Result |
| --- | --- |
| `test/ugcLocalAdminOperations.test.js` | 5 passed when run alone. Covers production refusal, the preview token, missing grants, one accepted operation, duplicate clicks, fixture ingestion, a second dispatch with no new submission, withheld financial progress, historical exposure rejection, and fixture verification that ignores a browser platform id. |
| `test/ugcOperationsApi.test.js` | 2 passed. Unauthenticated and production execution requests stay refused. |
| `test/ugcOperationalControls.test.js` | 6 passed. Closed authorizations, financial failure, settlement, and the recurring gate stay intact. |
| Frontend operations UI | 5 passed, including confirmation before the request is sent. |
| Frontend production build | Passed in 4.88s. |

Running the local admin file in the same Node process as the other UGC suites collided on the shared Mongoose connection. The isolated rerun passed. That collision did not write `ugc_validation`.

## Screenshots

Fixture data only. These are not the live 642-follower account.

- `docs/ugc/screenshots/phase-06d/confirmation.png`
- `docs/ugc/screenshots/phase-06d/accepted.png`
- `docs/ugc/screenshots/phase-06d/add-creator.png`

The accepted state says the request returned before provider collection finished and that the operation is waiting for the dispatcher. The dispatcher was not invoked for that fixture click, so no provider request left the machine.

## Owner action for the first UI-triggered live synchronization

Do not run this until it is separately approved.

1. Issue the authorization against Atlas database `ugc_validation` via `MONGODB_URI` only:

```bash
node scripts/ugcLocalInstagramAuthorization.js --issue --approve phase-6d-local-ui --actor <24-hex admin ObjectId>
```

2. Start the local API with `UGC_ENABLED=true` and `UGC_LOCAL_EXECUTION=local`. Do not set `UGC_PROVIDER_EXECUTION_ENABLED`. Do not run that process on Vercel.

3. Sign in as that administrator. The preview username and the preview token cannot perform this write. The administrator needs `request_synchronization`.

4. Open the synchronization page, confirm one operation for `___venkat.__.32`, and then invoke the dispatcher once for that accepted operation. Do not register either cron.

## Scoped Git summary

No commit, push, reset, stash, or merge was made.

Both UGC worktrees are on `feat/ugc-intelligence-platform`.

Completed UGC work in those worktrees includes the operations routes, local activation, the dispatcher, operational authorizations and grants, the Phase 6B through 6D documents, the fixture workspace, and the UGC workspace pages. `vercel.json` was not changed.

Unrelated changes already present in the UGC worktrees, and not part of this phase: backend `controllers/jeeMainMockTestController.js` and `models/JeeMainMockTestLead.js`; frontend JEE mock-test files and CRM login files (`CrmAuthFrame.jsx`, `crmLogin.css`, `WebsiteChatWidget.jsx`).

The primary backend checkout remains `feat/support-email-ambiguous-subscription-recovery` and contains its own support-email, answer-studio, and JEE result changes. The primary frontend checkout remains `main` and contains its own admin, chat, and UGC-path changes. This phase did not edit either primary checkout.

## Remaining production blockers

- Production provider execution remains disabled.
- The local authorization has not been issued.
- The preview token cannot write.
- Neither schedule nor dispatch cron is registered.
- Recurring collection has no approved account scope, frequency, budget, or expiry.
- The historical Instagram reservation of $0.50 remains unresolved. Both historical failed executions and both closed authorizations were left unchanged.
- YouTube operational ingestion, derived analytics, and extended retention stay restricted. The YouTube lock stays completed.
- Gemini classification stays blocked. The Gemini lock stays stopped.
- Billing stays disabled.
