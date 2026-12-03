# Phase 6D — Functional Instagram admin operations and local activation

Updated: 3 December 2026.

Local verdict: **PASS, LOCAL ACTIVATION PREPARED**.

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

1. Issue the authorization against `mongodb://127.0.0.1:27018/ugc_validation` only:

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
