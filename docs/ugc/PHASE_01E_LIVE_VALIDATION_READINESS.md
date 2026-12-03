# Phase 1E — Controlled live validation preparation

Status: **CONDITIONAL PASS** for preparation only. The dry run completed against a disposable database with zero provider requests. Live Instagram and YouTube validation was not executed. This is not approval to spend.

Verification date: 30 November 2026.

No Apify, YouTube, or Gemini request was sent. No production or Atlas database was opened. No cron, route, admin button, frontend change, or `.env` edit was made. `UGC_ENABLED` remains `false`. `UGC_PROVIDER_EXECUTION_ENABLED` remains absent from `.env`. `UGC_GEMINI_MODEL` remains `gemini-3.6-flash`. Actual API expenditure is **$0**.

## 1. Phase status

The existing execution engine is reused. A separate command, `scripts/ugcLiveValidation.js`, can rehearse the approved plan without calling a provider. The same command can later submit that plan only when every approval variable is present and the database is local. The application factories `createLiveExecutionEngine`, `createLiveInstagramAdapter`, and `createLiveYouTubeAdapter` still throw `provider_execution_disabled` after the flag check, including when both flags are exactly `true`.

Five safety gaps were confirmed in the Phase 1D.1 engine and closed here:

- A reservation that existed before the execution row was updated was looked up only on the current UTC day. A retry after midnight created a second hold. Recovery now reuses the original budget day.
- `timed_out` left the active-operation index, so a new paid run could start while the provider might still be charging. `timed_out` now stays in that unique index until an owner closes the row without a new submission and without setting the charge to zero.
- Adoption accepted a run that named the Actor and the profile URL. It now also requires `meta.userAgent` to equal `GuideXpertUGC/<execution id>`. The submit request sends that marker. A matching profile and Actor without that marker stays quarantined.
- `pollDue` bounded each request and could still walk the whole batch. It now stops before another provider call when the invocation budget is spent, and it does not treat that stop as proof the provider finished.
- A reported charge above `maxApprovedUsd` was stored and the unused hold was released. The day is now marked `spendingRestricted`. Later reservations for that provider are refused. The reported amount is kept.

YouTube project quota is still unverified. Live YouTube is refused until `UGC_VALIDATION_YOUTUBE_PROJECT_QUOTA_VERIFIED` is exactly `true`.

## 2. Files created and modified

Created:

- `services/ugc/validation/plan.js`
- `services/ugc/validation/authorize.js`
- `services/ugc/validation/indexes.js`
- `services/ugc/validation/transport.js`
- `services/ugc/validation/report.js`
- `services/ugc/validation/runner.js`
- `scripts/ugcLiveValidation.js`
- `test/ugcLiveValidation.test.js`
- `docs/ugc/PHASE_01E_LIVE_VALIDATION_READINESS.md`

Modified:

- `services/ugc/execution/engine.js`
- `services/ugc/execution/budget.js`
- `services/ugc/execution/states.js`
- `services/ugc/providers/instagram/adapter.js`
- `models/UgcProviderExecution.js`
- `models/UgcBudgetDay.js`
- `scripts/ensureUgcExecutionIndexes.js`
- `test/ugcDurableExecution.test.js`
- `docs/ugc/UGC_INDEX_RUNBOOK.md`

Not modified: `.env`, routes, `server.js`, `vercel.json`, frontend files, `middleware/requireAdminSection.js`, the YouTube adapter, the application live factories, and the WhatsApp credential validator.

## 3. Validation runner architecture

```text
node scripts/ugcLiveValidation.js
  -> disposable MongoDB, autoIndex off
  -> ensure and verify creator, account, execution, and budget indexes
  -> trusted plan policy: $0.50 and 3 quota units
  -> create the three approved executions
  -> reserve the approved caps
  -> print the report
  -> provider request function is not called

node scripts/ugcLiveValidation.js --live
  -> refuse unless every approval variable below is set
  -> refuse a remote MongoDB URI before connecting
  -> verify indexes and stop if any required index is missing
  -> build the validation transport
  -> submit once, then poll inside the invocation and session budgets
```

The script does not load `.env` and does not import `server.js`. Dry run is the default. `--live` is a separate branch. The transport allow-list is Instagram primary-actor run, run-status, and dataset reads, plus YouTube `channels.list`, `playlistItems.list`, and `videos.list`. Any other YouTube path is rejected before `fetch`. The YouTube key is sent as `X-Goog-Api-Key`, never as a query parameter. The Apify token is an `Authorization` header, never a query parameter. Errors passed to the report are sanitized.

The plan is fixed in code:

| Operation | Target | Cap | Estimate |
| --- | --- | --- | --- |
| `instagram_profile` | `https://www.instagram.com/___venkat.__.32/` | $0.10 | $0.001193 |
| `instagram_content` | same profile, 5 items | $0.40 | $0.002040 |
| `youtube_metadata` | `https://www.youtube.com/@adityamusic` | $0 | 3 documented units |

The Actor is `instagram-data-api/instagram-scraper`. The fallback Actor is rejected. There is no automatic retry of a paid submission. Profile and content are different operations, so both may be reserved together. Their caps sum to the $0.50 daily ceiling. A caller cannot pass a higher cap or a different URL.

## 4. Dry-run output

Command: `node scripts/ugcLiveValidation.js`

Result: `ok: true`, `mode: dry_run`, `externalRequests: 0`, `database: disposable`.

Indexes verified, `missing: []`:

`ugc_creators_status_name`, `ugc_accounts_creator`, `ugc_accounts_platform_normalized_key`, `ugc_accounts_platform_verified_id`, `ugc_executions_idempotency`, `ugc_executions_poll`, `ugc_executions_lease`, `ugc_executions_provider_run`, `ugc_executions_account`, `ugc_executions_active_operation`, `ugc_budget_days_provider`.

| Operation | Status | Run id | Estimated | Reserved | Actual | Identity |
| --- | --- | --- | --- | --- | --- | --- |
| `instagram_profile` | `queued` | none | $0.001193 | $0.10 | null | `not_run` |
| `instagram_content` | `queued` | none | $0.002040 | $0.40 | null | `not_run` |
| `youtube_metadata` | `queued` | none | $0 | $0 | null | `not_run` |

Every observed field was `not_collected`. Normalization was `not_collected`. The YouTube report names the expected channel id `UCNApqoVYJbYSrni4YsbXzyQ` and received null. The Instagram reports name the previously observed id `44314487500` and received null. That id is an observation from Phase 0C, not a new measurement.

Blockers printed by the dry run:

- Live authorization has not been granted.
- YouTube project quota has not been verified.
- Provider credentials were not loaded.

## 5. Required environment variable names

The script does not read `.env`. For a future live run the process environment must contain:

| Name | Required value |
| --- | --- |
| `UGC_VALIDATION_AUTHORIZATION` | `approved` |
| `UGC_ENABLED` | `true` |
| `UGC_PROVIDER_EXECUTION_ENABLED` | `true` |
| `UGC_VALIDATION_DAILY_LIMIT_USD` | `0.50` |
| `UGC_VALIDATION_DAILY_QUOTA_UNITS` | `3` |
| `UGC_VALIDATION_YOUTUBE_PROJECT_QUOTA_VERIFIED` | `true` |
| `UGC_INSTAGRAM_PRIMARY_ACTOR` | `instagram-data-api/instagram-scraper` |
| `APIFY_API_TOKEN` | present, not printed |
| `YOUTUBE_API_KEY` | present, not printed |
| `MONGODB_URI` | a local URI whose database is the disposable validation database |

Any other daily limit, quota, actor, or missing approval is `approval_required`. A `mongodb+srv://` URI is `remote_refused` before connect. These variables are not set by this phase. The application `.env` stays unchanged, so normal application startup cannot satisfy the live gate.

## 6. Exact API configuration

Instagram, one profile and one content run, primary Actor only:

- Profile input: `directUrls`, `resultsType: details`, `resultsLimit: 1`, contacts, nested comments, and raw off.
- Content input: `resultsType: posts`, `resultsLimit: 5`, `includeViews: true`, contacts and nested comments off.
- Query: `maxItems` equal to the requested count, `memory: 256`, `maxTotalChargeUsd` $0.10 or $0.40.
- Header on submit: `user-agent: GuideXpertUGC/<execution id>`.
- No fallback Actor and no second paid submit.

YouTube, one metadata pass:

- `channels.list` with `snippet,statistics,contentDetails` for handle `@adityamusic`.
- `playlistItems.list` for that channel's uploads playlist.
- `videos.list` for the returned video ids, at most one batch.
- Expected documented quota: 3 shared units. Dollar cost: $0.
- The transport rejects every other YouTube path before `fetch`.

Adoption of an ambiguous run requires the stored run record to echo the execution marker, the primary Actor, and the account profile URL. If a live Apify run object does not contain `meta.userAgent`, adoption stays unavailable and the row stays quarantined. Phase 0C did not save a run body that proves this field.

Shorts classification is not a pass condition. The normalizer keeps that field unsupported.

## 7. Database prerequisites

The dry run created a memory database, applied the local index scripts, and verified every index in section 4. Those scripts still refuse a remote URI. They were not run against Atlas.

Before any live submit, `verifyRequiredIndexes` must succeed on the local validation database. A missing unique index stops the command with `missing_indexes` and zero provider calls. The indexes that must be unique are the normalized account key, the verified platform id, the execution idempotency key, the active account-operation key (including `timed_out`), the provider run id, and the budget day key. Poll and lease indexes must also be present.

Local `autoIndex` is turned off for this command. Index creation is the explicit ensure step in the dry run, and a later live command only verifies.

## 8. Spending and quota approval

The budget policy is built from the plan constants, then checked against the environment on the live path. There is no default production allowance.

- Profile hold: $0.10. Content hold: $0.40. Combined daily ceiling: $0.50.
- YouTube hold: $0. Quota hold: 3 units.
- Estimated, reserved, and actual amounts stay separate.
- An unknown charge, including a local timeout, keeps the reservation.
- A numeric charge above the submitted cap sets `spendingRestricted` on the provider and records the actual amount. Further reservations are refused.
- YouTube live execution also requires the owner to verify the real project quota and set the verification variable. The number 10,000 is not assumed.

These caps are the proposed Phase 0C limits. They still need an explicit owner approval before `--live` is used. This document does not grant that approval.

## 9. Tests executed and results

| Suite | Result |
| --- | --- |
| `node scripts/ugcLiveValidation.js` | dry run ok, 0 external requests, 11 indexes verified |
| `test/ugcLiveValidation.test.js` | 4 passed |
| `test/ugcDurableExecution.test.js` | 20 passed |
| `test/ugcProviders.test.js` | 8 passed |
| Feasibility Instagram, YouTube, and Gemini | 29 passed |
| `test/ugcAdminFoundation.test.js` | 6 passed |
| `test/ugcProfileUrl.test.js` | 3 passed |
| `test/ugcIdentityReconcile.test.js` | 4 passed |
| `test/ugcCreatorManagement.test.js` | 9 passed |
| `test/whatsappConfigStatus.test.js` | 1 passed, 2 failed |

The new durable cases cover midnight reservation recovery, a timed-out refresh block, invocation-budget stop, over-cap spending lock, and adoption that rejects the same Actor and profile when the execution marker differs.

`npm test` was not run. It includes `test/supportEmailWebhook.test.js`, which imports `server.js` and loads `.env`.

The two WhatsApp failures are unchanged. Both fixtures set `GUPSHUP_SOURCE` to `9199999999999`. `utils/gupshupCredentialValidation.js` treats that sender as a placeholder, so `ready` is false. The third test in the file passes. The validator was not changed.

## 10. Outstanding blockers

- Owner approval for the $0.10, $0.40, and $0.50 caps has not been given.
- Both application flags remain off, and the validation authorization variable is not set.
- YouTube project quota has not been read from the Google Cloud project.
- Apify adoption cannot be used until a real run object echoes `meta.userAgent`.
- The Super Admin section bypass is unchanged. There is still no execution route, and the validation command does not go through that middleware.
- Atlas indexes are not applied. The live command must use a local validation database.
- Phase 0E remains blocked.

## 11. Manual actions required from the owner

1. Approve or reject the proposed caps and the single YouTube metadata pass.
2. Read the YouTube project's remaining quota and decide whether 3 shared units are acceptable.
3. Decide whether the Super Admin section bypass stays before any later module flag is enabled. This phase does not change it.
4. Provide a local MongoDB database for the live command. Do not use Atlas.
5. Export the variables in section 5 in a shell that is not the application `.env`.
6. Run the dry command again on the day of the check, then run the live command once.
7. Stop after the three operations. Do not add a cron or an admin button from this result.

## 12. Exact commands for a future approved live validation

Dry run, safe to repeat, no credentials and no provider calls:

```bash
node scripts/ugcLiveValidation.js
```

Live run, only after the approvals in section 11. Do not run this during preparation:

```bash
UGC_VALIDATION_AUTHORIZATION=approved \
UGC_ENABLED=true \
UGC_PROVIDER_EXECUTION_ENABLED=true \
UGC_VALIDATION_DAILY_LIMIT_USD=0.50 \
UGC_VALIDATION_DAILY_QUOTA_UNITS=3 \
UGC_VALIDATION_YOUTUBE_PROJECT_QUOTA_VERIFIED=true \
UGC_INSTAGRAM_PRIMARY_ACTOR=instagram-data-api/instagram-scraper \
APIFY_API_TOKEN=<token> \
YOUTUBE_API_KEY=<key> \
MONGODB_URI=mongodb://127.0.0.1:27017/ugc_validation \
node scripts/ugcLiveValidation.js --live
```

Apply the local indexes first if verification reports them missing:

```bash
UGC_INDEX_APPLY=1 MONGODB_URI=mongodb://127.0.0.1:27017/ugc_validation \
  node scripts/ensureUgcCreatorIndexes.js --database ugc_validation
UGC_INDEX_APPLY=1 MONGODB_URI=mongodb://127.0.0.1:27017/ugc_validation \
  node scripts/ensureUgcExecutionIndexes.js --database ugc_validation
```

Do not point `MONGODB_URI` at Atlas. Do not add these variables to the application `.env`.

## 13. Expected results and pass criteria

A later live run passes only when all of the following are true:

- The profile execution reaches `succeeded` with a string platform account id. Handle, follower count, following count, and content count are each `present`, `zero`, or `missing`. A missing count is not stored as zero.
- The content execution returns at most five normalized items. Likes, comments, views, plays, and timestamps are each `present`, `zero`, or `missing`. Views and plays stay separate. Collaborator ownership is explicit. The fallback Actor is absent.
- Actual Instagram usage is less than or equal to the submitted cap, and the sum of actual charges is less than or equal to $0.50. A missing usage total stays null.
- The YouTube channel id is `UCNApqoVYJbYSrni4YsbXzyQ`. Channel name, subscriber availability, video count, and total views are reported with their availability. Recent videos include views, likes, comments, duration, and publish time when the API provides them. Hidden subscriber counts stay hidden.
- Documented quota consumption is 3. The project quota was verified before the command, not assumed.
- No second paid submit occurs for the same account operation. An ambiguous or unknown timed-out row blocks a refresh.
- The report contains no API token, no signed media URL, and no raw provider body.
- Identity reconciliation writes the platform id only when the normalized id is present and, for YouTube, matches the expected channel id. A mismatch is withheld.

A charge above the cap is a failure even if the normalized fields are present. The provider day is then spending-restricted.

## 14. Emergency shutdown and cleanup

Stop the process. Nothing in this phase is registered with cron, so exiting the command stops polling. Do not start the command again for the same active operation. An ambiguous or timed-out row keeps its reservation and blocks a duplicate paid submit. Do not delete `ugc_budget_days` rows and do not set an unknown charge to zero. Manual close, when an owner accepts the unknown charge, uses the existing resolve path to `failed` or `cancelled` and does not submit again.

The dry-run database is in memory and disappears when the process exits. A later local `ugc_validation` database is not production. Do not run a drop or index command against Atlas. Leave `UGC_ENABLED` false in the application environment.

## Verdict

Preparation passed offline. The dry run reserved $0.50 of approved caps in a disposable database and made no provider call. Live validation is waiting for the owner approvals in section 11. Do not run `--live` until those approvals are explicit.
