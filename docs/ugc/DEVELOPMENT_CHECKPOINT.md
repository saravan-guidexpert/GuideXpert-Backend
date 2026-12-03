# UGC development checkpoint

Updated: 3 December 2026.

This file records the recovered checkpoint, the offline Phase 4A foundation, the blocked Phase 4B health check, the Phase 5A comparison engine, the Phase 5C comparison workspace, and the Phase 6A operational readiness pass. This file also records the 3 December 2026 repository consolidation.

## Repository structure (consolidated 3 December 2026)

The separate UGC worktrees are retired. The application has two working directories:

- `GuideXpert-Backend`
- `GuideXpert-Frontend`

`GuideXpert-Backend-ugc` and `GuideXpert-Frontend-ugc` were registered `git worktree` checkouts of those two repositories. Both were removed with `git worktree remove` (no force) on 3 December 2026, after the integration pull requests were merged. Their ignored `.env`, `node_modules` and `dist` were moved, not deleted, to `~/GuideXpert-consolidation-backup-2026-12-03/worktree-leftovers/`. The remote branch `feat/ugc-intelligence-platform` stays in both repositories for recovery.

| Repository | Pull request | Merge commit on `main` | Based on | UGC source |
| --- | --- | --- | --- | --- |
| Backend | #86 | `13d6d44` | `fba8fab` | `feat/ugc-intelligence-platform` `2d03ad2` |
| Frontend | #15 | `5118284` | `5122d17` | `feat/ugc-intelligence-platform` `8e05039` |

The backend integration was applied as a delta, not a merge of the feature history, so `2d03ad2` is not an ancestor of `main`. The frontend merge brought the feature history in. Every merge to `main` deploys to Vercel production. The UGC flags fail closed, so production keeps UGC disabled unless a `UGC_*` variable is set to exactly `true` (see Production safety).

What differs from the feature branches:

- Backend: the 39 screenshots in `docs/ugc/screenshots/` are not in `main`. They show provider-collected values. `docs/ugc/screenshots/README.md` explains this and `.gitignore` keeps image files out. The originals remain on `feat/ugc-intelligence-platform`.
- Backend: `scripts/ugcAnalyticsPreview.js` and the `x-ugc-preview` CORS header were not carried over. That script answered `/api/admin/ugc/*` without a session, using a request header. The phase documents still mention it as history.
- Frontend: the development-only fake sign-in for `admin` / `admin123` and the `x-ugc-preview` request header were removed from `src/utils/adminApi.js`. The workspace signs in with a real administrator against a real backend. The fixed proxy to port 5099 in `vite.config.js` was removed, and `npm run dev:ugc-local` was added.
- Backend service: `services/ugc/operations/localOperation.js` replays a repeated request key before the cooldown, active-synchronization and financial checks refuse. Previously the second of two concurrent clicks could be answered 409 or 403 instead of the idempotent duplicate response. It still never submits provider work.
- Backend test: `test/ugcLocalAdminOperations.test.js` no longer assumes the first of two concurrent requests wins.
- Backend test: `test/ugcProductionSafety.test.js` is new (see Production safety).

The previous primary checkouts were preserved before integration:

- Local branch `backup/primary-backend-wip-20261203` (backend) and `backup/primary-frontend-ugc-old-20261203` (frontend). They are not pushed. The frontend backup holds the earlier UGC copy, including `InstagramDashboard`, `YouTubeDashboard`, `ContentLibraryStudio`, `AccountStudio`, `CreatorStudio` and `content-studio.css`, which are not in the new workspace.
- The primary backend working tree was identical to `origin/main` apart from untracked files. The only unique file, `data/jeeMockTestResults.json`, holds student contact details. It is untracked, stays untracked, and must never be committed.
- A 0700 backup folder `~/GuideXpert-consolidation-backup-2026-12-03/` holds git bundles, patches, the previous `.env` files and the execution lock files. It is outside the repositories.

## Completed phases

Phases 3A, 3B, and 3C are recorded as local passes. Phase 4A is an offline pass. Phase 4B.1 sent one text generation and received HTTP 503, so Phase 4B remains blocked. Phase 5A added a deterministic comparison engine. Phase 5C exposes that engine through a read-only admin API and replaces the comparisons placeholder. Phase 6A connects onboarding, verification, collection, and synchronization status with fixture providers, and leaves live execution refused. `UGC_CLASSIFICATION_ENABLED` remains `false`. `UGC_LIVE_SYNC_ENABLED` was not enabled.

## Phase 4A

The classification foundation is in `services/ugc/classification/`. Live Gemini calls are refused. Mock classification, validation, leases, human review, isolated genre analytics, and the evaluation harness are covered by `test/ugcClassification.test.js` (13 passed). Existing analytics, admin, and Gemini feasibility suites also passed (41 passed in the combined run). Details are in `docs/ugc/PHASE_04A_GENRE_CLASSIFICATION_FOUNDATION.md`.

`/ugc/admin/genres` still shows the unavailable state. No genre was written to the validation content.

## Preserved uncommitted work

Both UGC worktrees had uncommitted JEE mock-test email and marks edits. They were identical to what is already on `main` and were stored in each repository's stash (`git stash list`). Nothing else was left uncommitted.

## Validation database

`mongodb://127.0.0.1:27018/ugc_validation` was already running. It was read again on 3 December 2026 and not rebuilt. The earlier table was the pre-6B.5 snapshot. Phase 6B.5 added one account observation, refreshed the five known Instagram items, and completed one synchronization.

| Record | Count on 3 December 2026 |
| --- | --- |
| Creators | 2 |
| Platform accounts | 2 |
| Account metric snapshots | 3 |
| Instagram content | 5 |
| YouTube content | 5 |
| Content associations | 10 |
| Content metric snapshots | 15 |
| Completed ingestions | 5 |
| Completed synchronizations | 1 |

The latest Instagram account observation is 642 followers, 395 following, and 10 provider-reported posts, observed at `2026-12-02T18:41:50.174Z`. November 30 still has reserved $0.50 and settled $0.003233. December 2 settled $0.003233 with reserved $0. Both original failed executions still have `actualUsd` null, charge `unknown`, and no provider run id. Their reserved amounts remain $0.10 and $0.40. The Phase 6B.5 authorization and the Phase 1F.2 retry stay closed. The `admins` collection is empty. No classification collection is present.

The intermittent failures of `test/ugcLocalAdminOperations.test.js` that were first attributed to a shared Mongoose connection had two test-side causes. The duplicate-request test sends two concurrent requests with the same key. It assumed the first call was always the winner, and it started before Mongoose had finished building the unique request-key and active-synchronization indexes, which happened under load. The test now identifies the winner by the `duplicate` flag and waits for the model indexes. The service also replays a known request key before refusing, so a real double click gets the idempotent answer. After the fixes, all 29 UGC test files passed together in 8 of 8 runs; before them, 1 of 3 runs failed. Each file runs in its own process with its own in-memory database, so there was no shared-connection collision.

Run the UGC suite one file per process:

```sh
for f in test/ugc*.test.js; do node --test "$f" || break; done
```

## Local validation state

The validation database, execution locks and local credential moved with the code, because the lock and credential paths are resolved from the repository root. They are now in `GuideXpert-Backend`:

- `.ugc-validation/db`: the `ugc_validation` MongoDB data directory, served on `127.0.0.1:27018`.
- `.ugc-validation/youtube-operational-sync-6b1.json`: the completed YouTube lock.
- `.ugc-validation/gemini-text-health-4b1.json`: the stopped Gemini lock.
- `.ugc-validation/phase-1f-live.json`: the Phase 1F validation record.
- `.ugc-validation/start-operational-api.js`: the isolated launcher.
- `.ugc-local-credential`: the local administrator credential.

All are ignored by Git. The lock files were moved, not recreated, and their SHA-256 values are unchanged. mongod was stopped cleanly, the directory was renamed in place, mongod was restarted on the new path, and every collection count and a full logical dump matched the state before the move. The local credential and `ugc_validation` data are not for production.

## Production safety

Every flag fails closed. A flag is on only when it is exactly the string `true`. `test/ugcProductionSafety.test.js` runs with none of the `UGC_*` variables set and `VERCEL=1`, with network access stubbed:

- All 33 routes under `/api/admin/ugc` answer 403 `ugc_disabled` for anonymous callers, an administrator without the `ugc` section, an administrator with it, and a Super Admin.
- With only `UGC_ENABLED=true`, every route answers 401 without a session and 403 without the `ugc` section.
- Execution routes answer 403 `live_execution_disabled` on Vercel even with `UGC_LOCAL_EXECUTION=local`, and also when `UGC_LOCAL_EXECUTION` is unset.
- `UGC_PROVIDER_EXECUTION_ENABLED=true` turns local activation off, and live transports refuse without it.
- The scheduler, dispatcher and retention cleanup routes are refused by default. With the scheduler and dispatcher flags set, they still return `provider_execution_disabled`.
- `vercel.json` registers no UGC cron, no UGC variable is set in it, `.env.example` defaults every `UGC_*` flag to `false`, and `server.js` starts no UGC scheduler.
- No provider request was made.

Before merging to `main`, confirm in the Vercel project `gxp-backend` that none of `UGC_ENABLED`, `UGC_PROVIDER_EXECUTION_ENABLED`, `UGC_LIVE_SYNC_ENABLED`, `UGC_CLASSIFICATION_ENABLED`, `UGC_SCHEDULER_ENABLED`, `UGC_DISPATCHER_ENABLED` and `UGC_RETENTION_CLEANUP_ENABLED` is `true`, and that `UGC_LOCAL_EXECUTION` is unset. Rollback is a revert of the pull request, or Vercel's instant rollback to the previous production deployment. The change adds only new `ugc_*` collections and runs no migration or index script.

## Local development

Run one backend and one frontend.

Normal development, using the existing local configuration:

```sh
cd GuideXpert-Backend && npm run dev
cd GuideXpert-Frontend && npm run dev
```

UGC against the local validation database:

```sh
# 1. Local MongoDB for the validation data
cd GuideXpert-Backend/.ugc-validation
/Users/venkatesh/.cache/mongodb-binaries/mongod-arm64-darwin-7.0.24 \
  --dbpath "$PWD/db" --bind_ip 127.0.0.1 --port 27018 --fork --logpath "$PWD/mongod.log"

# 2. Isolated operational API on 127.0.0.1:5119. It pins the database to
#    ugc_validation and sets UGC_ENABLED=true and UGC_LOCAL_EXECUTION=local.
#    It leaves UGC_PROVIDER_EXECUTION_ENABLED, the scheduler and the dispatcher unset.
cd GuideXpert-Backend && node .ugc-validation/start-operational-api.js

# 3. The same frontend, proxied to that API
cd GuideXpert-Frontend && npm run dev:ugc-local
# Open http://localhost:5173/ugc/admin/login
```

Do not point the normal `npm run dev` backend at `ugc_validation`. The primary `.env` uses a remote database, and the isolated launcher is the only supported way to run against the validation data. Stop mongod with `kill -TERM <pid>`.

## Phase 4B.0

`docs/ugc/PHASE_04B0_GEMINI_LIVE_READINESS.md` records the Phase 0E failures, the current pricing and video-documentation review, and one unsent `generateContent` health check for `gemini-3.6-flash`. No generation was sent. The internal Gemini reservation remains $0.025821, with $0.974179 left against the $1 planning cap. That cap is not a Google billing control.

## Phase 4B.1

One authorized `generateContent` call to `gemini-3.6-flash` returned HTTP 503 in 33,608 ms. No usage or classification was returned. The lock status is `stopped`. The preserved reservation remains $0.025821, with $0.974179 left and `actualBilledUsd` null. Details are in `docs/ugc/PHASE_04B1_GEMINI_TEXT_HEALTH_CHECK.md`.

## Phase 5A

`services/ugc/comparison` compares two to five creators or accounts from stored analytics. The validation Instagram and YouTube accounts match the recorded sample figures. Follower-based engagement is not ranked against view-based engagement, and there is no overall winner. Details are in `docs/ugc/PHASE_05A_INFLUENCER_COMPARISON_ENGINE.md`.

## Phase 5C

`GET /api/admin/ugc/analytics/comparisons` reads the Phase 5A engine. The comparison page at `/ugc/admin/comparisons` shows the stored Instagram and YouTube validation accounts, with cross-platform limits, deterministic insights, and unavailable genre and AI sections. No Gemini call was made. Details are in `docs/ugc/PHASE_05C_COMPARISON_APIS_AND_FRONTEND.md`.

Local workspace: `http://localhost:5173/ugc/admin/comparisons`

## Phase 6A

`docs/ugc/PHASE_06A_OPERATIONAL_SYNC_READINESS.md` records the local pass. Creator registration, fixture identity verification, ingestion, analytics, and a second historical snapshot work on a disposable database. The Synchronization page shows the two stored validation accounts as partial collections and shows zero synchronization rows. Execution endpoints refuse a Super Admin and ignore a browser-supplied budget. The Instagram $0.50 reservation, the current Apify balance, and the YouTube project quota remain unresolved. No provider was called.

Local workspace: `http://localhost:5173/ugc/admin/sync`

## Phase 6B.1

`docs/ugc/PHASE_06B1_YOUTUBE_LIVE_SYNC_PREPARATION.md` records the YouTube preparation pass, the transport readiness, and the one authorized live validation. The owner verified project `guidexpert-ugc` at 10,000 shared units with billing disabled. The one-shot command ran once on 2 December 2026. All three reads returned HTTP 200 for `@adityamusic`, and the execution lock is `completed`. No YouTube data was written to MongoDB. The command must not be repeated.

## Phase 6B.2

`docs/ugc/PHASE_06B2_YOUTUBE_COMPLIANCE_AND_INGESTION.md` records the offline compliance pass. Operational YouTube responses withhold unapproved derived metrics and omit expired API data. The completed YouTube lock was not rerun or imported. The unsent audit draft is `docs/ugc/YOUTUBE_ANALYTICS_APPROVAL_APPLICATION.md`.

## Phase 6B.3

`docs/ugc/PHASE_06B3_COMPLIANCE_CLOSURE.md` records the offline closure pass. Expired and undated YouTube identity fields are withheld from operational responses. Cleanup can run only on a disposable database and is not scheduled. Deletion requests are recorded and processing stays blocked until a channel owner can be verified. The audit form was not submitted.

## Phase 6B.4

`docs/ugc/PHASE_06B4_INSTAGRAM_RECONCILIATION_AND_READINESS.md` records the offline reconciliation. The two failed Instagram executions still have no run id and `actualUsd` null. The $0.50 reservation stays unresolved. The closed retry authorization was not reopened. `node scripts/ugcInstagramOperationalSync.js --execute` refuses before any Actor request. No Apify call was made. Additional expenditure is ₹0.

## Phase 6B.5

`docs/ugc/PHASE_06B5_INSTAGRAM_OPERATIONAL_SYNC.md` records the authorized live synchronization. One profile run and one content run completed for `___venkat.__.32`. The new observation is 642 followers, 395 following, and 10 provider-reported posts, with 5 collected items. The historical $0.50 reservation remains. The command must not be run again.

## Phase 6C

`docs/ugc/PHASE_06C_OPERATIONAL_CONTROLS_AND_AUTOMATION.md` records the offline operations pass. Manual synchronization, permissions, financial limits, and scheduler eligibility work with mocks. The cron route is not activated and `vercel.json` was not changed. Production provider submission stays disabled. No Actor run was submitted.

## Phase 6D

`docs/ugc/PHASE_06D_FUNCTIONAL_ADMIN_OPERATIONS.md` records the local admin workflow. A confirmed operation returns before provider collection, and a separate dispatcher is prepared to advance it. The local authorization for `___venkat.__.32` was not issued. `UGC_LOCAL_EXECUTION` was not set in the environment. Neither `/api/cron/ugc-schedule` nor `/api/cron/ugc-dispatch` is registered. No Actor run was submitted.

## Phase 6D.1

One local administrator, `ugc-local-operator`, was created in `ugc_validation`. It is not a Super Admin. Its only operational grant is `request_synchronization`, and its section access is `ugc`. Authorization `phase-6d-instagram-local-ui` is active, with one profile use and one content use remaining, and it expires at `2026-12-03T19:16:06.338Z`. The operational API is `http://127.0.0.1:5119` and the workspace is `http://localhost:5173/ugc/admin` through `npm run dev:ugc-local` in `GuideXpert-Frontend`. No Actor run has been submitted. The historical $0.50 reservation is unchanged.

## Next phase

Phase 6D.1, the first UI-triggered Instagram synchronization, now runs on the consolidated repositories.

The owner signs in and confirms one synchronization in the local workspace. Do not run `node scripts/ugcLocalDispatch.js --dispatch --approve phase-6d-local-ui` before that confirmation. Repeating that command continues the same accepted operation. Do not set `UGC_PROVIDER_EXECUTION_ENABLED`. Do not register `/api/cron/ugc-schedule` or `/api/cron/ugc-dispatch`. Do not run the Phase 6B.5 command again, clear the $0.50 reservation, or reopen a closed authorization. Do not retry Gemini or YouTube, enable production synchronization, or deploy.
