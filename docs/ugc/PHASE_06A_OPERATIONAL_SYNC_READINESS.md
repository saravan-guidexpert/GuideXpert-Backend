# Phase 6A — Operational synchronization readiness

Updated: 2 December 2026.

Local verdict: **pass**. No Apify, Instagram, YouTube, or Gemini request was made. Live execution remains disabled. Additional expenditure is ₹0.

## 1. Phase verdict

The onboarding path works on a disposable database with fixture providers: a creator and account are registered, identity is verified only through the existing reconciliation service, collection is ingested, analytics become readable, and a later refresh stores a second account snapshot.

The mounted HTTP execution routes refuse every request, including a Super Admin request that supplies a budget. Read-only operational status is available behind the existing UGC authentication and feature flag.

## 2. Architecture

The existing creator service, identity reconciliation, durable execution engine, synchronization runner, ingestion, analytics, budget, and quota controls stay in place. This phase adds a read model and a fixture-only service path.

- `services/ugc/operations/onboarding.js` is not mounted on HTTP. `verifyWithFixture` and `collectWithFixture` refuse `live: true` and any resolved identity whose source is not `fixture`.
- Verification calls `reconcileResolvedIdentity`. It does not invent a platform id.
- Collection calls `loadEligibleAccount`, so an unverified account cannot be collected, then `requestManualRefresh` with `live: false`.
- `routes/ugcOperationsRoutes.js` mounts read endpoints and five execution endpoints. Every execution endpoint returns `403 live_execution_disabled` before the engine is loaded.
- Operational state is derived while reading. The validation accounts were not migrated.

Derived states, in priority order: archived, collecting, refresh failed, awaiting verification, awaiting collection, partial collection, analytics available. `verification_failed` is returned by a fixture verification that the reconciliation service rejects. It is not written onto the account.

## 3. Existing implementation gaps

Before this phase, creator accounts could be registered with `platformAccountId: null` and `identityStatus: pending_verification`, but no admin route connected that registration to verification, collection, or synchronization status. `requestManualRefresh` existed and already refused `live: true`, and it was not mounted.

The admin model still has only `sectionAccess` and `isSuperAdmin`. It cannot safely grant chargeable actions separately from viewing analytics. Those actions stay denied.

The Instagram reservation of $0.50 is still unresolved. The YouTube project quota was not read. The free-credit gate stays blocked.

## 4. Files created and modified

Created:

- `services/ugc/operations/permissions.js`
- `services/ugc/operations/coverage.js`
- `services/ugc/operations/readiness.js`
- `services/ugc/operations/onboarding.js`
- `routes/ugcOperationsRoutes.js`
- `test/ugcOperations.test.js`
- `test/ugcOperationsApi.test.js`
- `docs/ugc/screenshots/phase-06a/`

Modified in the UGC worktrees:

- `routes/ugcAdminRoutes.js` mounts `/operations`.
- `scripts/ugcAnalyticsPreview.js` adds the three read-only local routes. It has no execution route.
- Frontend `OperationsPages.jsx`, creator actions, `adminApi.js`, `App.jsx`, the comparison fixture guard, and the workspace stylesheet.

Existing JEE, CRM, and earlier UGC edits were left in place. `vercel.json`, `.env`, and the Gemini lock were not modified. Nothing was committed or merged.

## 5. End-to-end onboarding workflow

1. An administrator creates a creator and adds an Instagram profile URL or a YouTube channel URL.
2. `parseProfileUrl` normalizes the handle or channel id and stores the account as pending verification.
3. A fixture verification supplies the provider-resolved platform id. Reconciliation persists it only when the creator, account, canonical URL, and platform agree.
4. A missing platform id returns `verification_failed` and leaves the account pending.
5. A platform id already verified on another account returns `identity_conflict`.
6. An archived account returns `account_archived`.
7. Collection requires the verified id. The fixture engine submits the profile and content operations, ingestion writes the snapshots, and account analytics then show the fixture followers.
8. A second refresh with a changed fixture observation writes a second account metric snapshot. The first snapshot remains.

YouTube content-only synchronization still requires an uploads playlist stored by a prior channel result. `authorizePolicy` does not persist `uploadsPlaylistId`. The fixture proof in this phase is the Instagram full scope, plus a YouTube profile attempt that stops at a zero quota ceiling.

## 6. Operational authorization

| Permission | Decision |
| --- | --- |
| View analytics, manage creators, view operations | Allowed for an administrator with the `ugc` section, and for a Super Admin, after `UGC_ENABLED=true`. |
| Verify identity, request collection, request refresh, manage schedules | Denied for everyone, including a Super Admin. Code: `live_execution_disabled`. |
| View financials | Denied. The section list has no UGC finance permission. Code: `financial_permission_undefined`. |

`requireUgcEnabled` still returns `ugc_disabled` when the feature flag is false. A Super Admin does not bypass that flag, the financial withholding, or the execution refusal.

## 7. Synchronization API contracts

Contract version: `ugc-operations-1`.

Read routes, behind `requireUgcEnabled`, `requireAdmin`, and `requireAdminSection('ugc')`:

- `GET /api/admin/ugc/operations/overview`
- `GET /api/admin/ugc/operations/history`
- `GET /api/admin/ugc/operations/providers`

Accepted filters are `platform`, `creatorId`, `accountId`, `status`, `from`, and `to`. Any other key returns `400`. History returns stored `UgcSynchronization` rows only. With zero rows, the overview says the existing observations are validation samples.

Execution routes, all `POST`, all refused:

- `/operations/accounts/:accountId/verify`
- `/operations/accounts/:accountId/collect`
- `/operations/accounts/:accountId/refresh-profile`
- `/operations/accounts/:accountId/refresh-content`
- `/operations/accounts/:accountId/synchronize`

A body containing `budget`, `authorization`, or `spendingLimit` is ignored and reported as `ignoredClientBudget: true`. No provider execution is created.

The local preview on `127.0.0.1:5099` exposes only the three GET routes. A POST to the preview returns `404`.

## 8. Provider-specific readiness

Instagram remains primary-only on `instagram-data-api/instagram-scraper`. The adapter accepts 1 to 5 posts. Profile estimate is $0.001193. Five-post content estimate is $0.00204. The synchronization caps remain $0.10 for profile and $0.40 for content. The two failed executions still have no Actor run id, `actualUsd: null`, and charge state `unknown`.

YouTube continues to use `channels.list`, `playlistItems.list`, and `videos.list`. Each is recorded as 1 shared quota unit. `search.list` is not used. A channel read plus one uploads page plus one videos batch is 3 shared units. `videos.list` can batch 50 ids, and that batch size does not raise the 5-item synchronization cap. Shorts are not inferred from duration. The project quota value is `unverified`.

Gemini classification stays disabled. The lock status is `stopped`, the previous HTTP status is 503, and retry is false. The readiness response does not include the preserved ledger.

The local preview process does not load provider credentials, so its readiness response reports both providers as not configured. That boolean is not a credential check against a deployed environment.

## 9. Financial safety

No second budget system was added. New revision paths were not introduced. `reviseSettledCharge` was not used.

The provider response withholds `reservedUsd`, `settledUsd`, and the collection-option dollar estimate. It may show that an unknown charge exists and how many such executions are stored. The validation database has 2.

The free-credit gate and the YouTube quota gate are `blocked`. An application ceiling is not evidence that the provider cannot bill. The earlier Apify free-credit reading is not treated as current.

The $0.50 Instagram reservation was not cleared. The closed retry authorization remains `unresolved_exposure_retained`.

## 10. Synchronization Center screenshots

Local page: `http://127.0.0.1:5179/ugc/admin/sync`

- Desktop, 1440×900: `docs/ugc/screenshots/phase-06a/sync-desktop-1440.png`
- Mobile, 390×844: `docs/ugc/screenshots/phase-06a/sync-mobile-390.png`
- Settings, 1440×1100: `docs/ugc/screenshots/phase-06a/settings-desktop-1440.png`
- Creator actions, 1440×1000: `docs/ugc/screenshots/phase-06a/creator-desktop-1440.png`

The desktop page shows 2 tracked accounts, 0 awaiting verification, 2 partial collections counted as analytics available, and 0 synchronization rows. Both accounts are labeled “Stored observation. Not a synchronization run.” History says no operational synchronization history is stored. There is no Sync now button.

At 390px the document width is 390. The account table scrolls inside its region (`324` visible, `1436` wide) and the page itself does not overflow.

Filtering `accountId=6b0d9c7f6485dc04190f76c8` shows the Instagram account and hides the YouTube account.

## 11. Creator management integration

The creator detail page keeps the existing management layout. Verify account, Collect data, Refresh profile, and Refresh content render disabled. View synchronization history is a real link to the filtered Synchronization page.

The verified validation account shows “Live execution is disabled.” It does not offer an enabled collection action.

## 12. Scheduling design

No cron was registered and `vercel.json` was not edited.

The current deployment already runs eight jobs every minute (`send-reminders`, `send-meetlinks`, `send-30min-reminders`, `retry-whatsapp`, `send-iit-reminders`, `send-guidance-reminders`, `send-iit-telugu-sms`, `process-chatbot-inbound`) and `support-email-reconcile` every 15 minutes. The Node function `maxDuration` is 60 seconds. This phase does not assume the plan can accept another frequency.

The existing scheduler already has the production shape to reuse later:

- one disabled policy per account, with profile and content intervals of 24 hours, a one-hour cooldown, and a maximum of 5 items;
- bounded batches, at most 25 and 5 by default;
- an invocation budget, currently 30 seconds, which must remain inside the 60-second function limit;
- database leases and recovery of an expired claim;
- one active synchronization per account;
- quota and daily ceilings from the existing budget day;
- failed work left for recovery, with cooldown and backoff before another submission.

A future UGC schedule should be a separate path from the GuideXpert jobs above. It should not be added until the owner approves the frequency and the provider gates are open.

## 13. Collection coverage strategy

The stored samples remain 5 Instagram items out of 10 reported, 5 YouTube videos out of 34,005 reported, and one account snapshot per platform. Complete history is not collected.

| Option | Availability | Expected requests | Estimate |
| --- | --- | --- | --- |
| Latest 5 | Available under the current cap | Instagram: 1 profile run and 1 content run. YouTube: 3 shared units for channel + one uploads page + one videos batch. | Instagram about $0.002724. Storage: 1 account snapshot and up to 5 content snapshots. |
| Latest 10 | Unavailable | The adapter and synchronization cap reject more than 5. | Not estimated as an available operation. |
| Latest 25 | Unavailable | Same cap. | Not available. |
| Latest 50 | Unavailable | `videos.list` can batch 50 ids. The synchronization cap remains 5. | Not available. |

Historical growth comes only from a later genuine observation. The browser readiness payload omits the dollar estimate.

## 14. Security findings

- The comparison layout fixture renders only when `import.meta.env.DEV` is true. The production bundle does not contain `@fixture.a` or `Fixture A`.
- The local preview login shortcut remains inside the development branch. The production bundle does not contain the preview token. The preview header is attached only in development.
- The preview listens on `127.0.0.1:5099`, allows only GET and OPTIONS, and rejects a request that is not from loopback or lacks the local preview header.
- Production operations routes return `401` without a token and `403` for an administrator outside the UGC section.
- A browser-supplied budget or authorization cannot create a provider execution.
- Dollar amounts and credentials are not returned by the readiness route.

The section model still cannot express a finance permission. That is recorded as a decision, and the chargeable controls stay disabled.

## 15. Backend and frontend test results

Disposable memory databases and fake transports only.

Backend, 53 passed and 0 failed:

- operational onboarding, including verification failure, identity conflict, archived account, spending restriction, unknown charge, a second snapshot, and a YouTube profile attempt at quota 0 that makes no provider call;
- operations API, including feature-flag refusal for a Super Admin and execution refusal with a client budget;
- synchronization, including duplicate and concurrent protection, cooldown, expired lease recovery, timeout and ambiguous submission, ingestion failure without a second submission, and disabled live refresh;
- comparison, analytics, and classification regressions.

Frontend, 26 passed across the UGC page tests, including loading, empty, blocked, stored-observation, and settings states. `npm run build` completed. The production bundle has no live execution client for these routes.

## 16. Existing data preservation

Read again after the browser session, with `autoIndex: false`. No writes.

| Record | Count |
| --- | --- |
| Account metric snapshots | 2 |
| Instagram content | 5 |
| YouTube content | 5 |
| Content associations | 10 |
| Content metric snapshots | 10 |
| Completed ingestions | 3 |
| Synchronization rows | 0 |

Instagram budget day `2026-11-30`: reserved $0.50, settled $0.003233, unsettled executions `6b0d9c7f6485dc04190f76d1` and `6b0d9c7f6485dc04190f76d5`. Both still have `actualUsd: null`, charge `unknown`, and no Actor run id. The later successful runs remain settled at $0.001193 and $0.00204. The retry authorization is closed, `ownerAcceptance` is `unresolved_exposure_retained`, and `priorExposureUsd` is 0.5.

The Gemini lock `.ugc-validation/gemini-text-health-4b1.json` is still `stopped`, HTTP 503, reserved $0.025821, remainder $0.974179, and `actualBilledUsd` null.

## 17. Exact owner actions required before live execution

1. Reconcile the unresolved $0.50 Instagram exposure in the Apify console. Do not clear or replace it in the application. The evidence is the two unsettled executions above, the budget day, and the closed retry authorization.
2. Read the current Apify plan, included credit, usage, and whether paid overage is possible. The older free-plan balance is not current evidence.
3. Read the YouTube Cloud Console quota for this project's key. The published 10,000-unit default is not this project's remaining quota.
4. Decide whether to add a distinct finance and operations permission. Until that exists, chargeable actions remain denied for every administrator.
5. Give written approval for one bounded live scope. Leave `UGC_LIVE_SYNC_ENABLED` false until that approval. The Phase 6A HTTP routes refuse execution even if that flag is later set.

## 18. Exact proposed first live collection scope

This is a proposal. It was not executed.

After the owner actions above, the first scope is one already verified Instagram account, latest 5 items only, profile plus content, primary Actor `instagram-data-api/instagram-scraper` only, with the existing caps of $0.10 and $0.40. If ingestion fails, the succeeded provider execution stays held and is not submitted again.

A YouTube scope is separate and later: one verified channel, `channels.list` plus one `playlistItems.list` page plus one `videos.list` batch, 3 documented shared units, latest 5, and only after the project quota is read. No `search.list`, no Shorts inference, and no Gemini call.

## 19. Remaining blockers

- The $0.50 Instagram reservation is unresolved.
- Current Apify billing eligibility was not read.
- Current YouTube project quota was not read.
- The admin model cannot grant chargeable operations separately from the UGC section.
- HTTP execution is unconditionally disabled.
- Gemini remains stopped on HTTP 503. Phase 4B.2 and Phase 5B were not started.
- Only the latest-5 collection option is available.
- No UGC cron is registered.
