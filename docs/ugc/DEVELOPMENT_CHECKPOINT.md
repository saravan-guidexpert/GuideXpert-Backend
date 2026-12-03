# UGC development checkpoint

Updated: 3 December 2026 (production Vercel UGC integration — functional deploy path).

This file records the recovered checkpoint, the offline Phase 4A foundation, the blocked Phase 4B health check, the Phase 5A comparison engine, the Phase 5C comparison workspace, the Phase 6 operational passes, the offline Phase 7 content-intelligence pass, the Atlas validation-database migration, the offline Phase 8 AI comparison pass, the 3 December 2026 repository consolidation, and the production Vercel UGC integration that enables controlled functional testing on the existing website.

## Operational database (Atlas)

- Connection variable: `MONGODB_URI` only (no alternate URI names).
- Isolated UGC database: **`ugc_validation`** on the existing GuideXpert Atlas cluster.
- Production application database: **`test`** (unchanged; do not point UGC operational tooling at it).
- Isolated launcher sets `UGC_VALIDATION_DATABASE=ugc_validation` and fails closed if another database is selected.
- Safe UGC API command: `cd GuideXpert-Backend && npm run dev:ugc-validation` (or `node .ugc-validation/start-operational-api.js`).
- Frontend against that API: `cd GuideXpert-Frontend && npm run dev:ugc-local`.
- Normal `npm run dev` keeps production database behaviour (defaults to `test` from the cluster URI).
- Local `127.0.0.1:27018` data and `.ugc-validation/backups/` are retained for recovery only. Operational API and watcher must not depend on them.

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

Phases 3A, 3B, and 3C are recorded as local passes. Phase 4A is an offline pass. Phase 4B.1 sent one text generation and received HTTP 503, so Phase 4B remains blocked. Phase 5A added a deterministic comparison engine. Phase 5C exposes that engine through a read-only admin API and replaces the comparisons placeholder. Phase 6A connects onboarding, verification, collection, and synchronization status with fixture providers, and leaves live execution refused. Phase 7 connects stored classifications to analytics with a mocked provider. `UGC_CLASSIFICATION_ENABLED` remains `false`. `UGC_LIVE_SYNC_ENABLED` was not enabled.

## Phase 4A

The classification foundation is in `services/ugc/classification/`. Live Gemini calls are refused. Mock classification, validation, leases, human review, isolated genre analytics, and the evaluation harness are covered by `test/ugcClassification.test.js` (13 passed). Existing analytics, admin, and Gemini feasibility suites also passed (41 passed in the combined run). Details are in `docs/ugc/PHASE_04A_GENRE_CLASSIFICATION_FOUNDATION.md`.

`/ugc/admin/genres` still shows the unavailable state. No genre was written to the validation content.

## Preserved uncommitted work

Both UGC worktrees had uncommitted JEE mock-test email and marks edits. They were identical to what is already on `main` and were stored in each repository's stash (`git stash list`). Nothing else was left uncommitted.

## Validation database

Historical note: before 3 December 2026 evening, validation data lived on loopback `127.0.0.1:27018/ugc_validation`. That dataset was migrated to Atlas database **`ugc_validation`**. The earlier table below was the pre-6B.5 snapshot. Phase 6B.5 added one account observation, refreshed the five known Instagram items, and completed one synchronization.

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

Execution locks, credentials and recovery artifacts resolve from the repository root in `GuideXpert-Backend`:

- `.ugc-validation/db`: retained local WiredTiger copy of the pre-migration validation data (recovery only; not required for API/watcher).
- `.ugc-validation/backups/`: mongodump taken before the Atlas migration.
- `.ugc-validation/youtube-operational-sync-6b1.json`: the completed YouTube lock.
- `.ugc-validation/gemini-text-health-4b1.json`: the stopped Gemini lock.
- `.ugc-validation/phase-1f-live.json`: the Phase 1F validation record.
- `.ugc-validation/start-operational-api.js`: isolated launcher (uses `MONGODB_URI` + explicit `ugc_validation`).
- `.ugc-local-credential`: the local administrator credential.

All are ignored by Git. Operational components connect through `MONGODB_URI` with `dbName: ugc_validation`. The local credential and recovery copies are not for production.

## Production safety

Every flag fails closed. A flag is on only when it is exactly the string `true`. `test/ugcProductionSafety.test.js` runs with none of the `UGC_*` variables set and `VERCEL=1`, with network access stubbed:

- All routes under `/api/admin/ugc` answer 403 `ugc_disabled` for anonymous callers, an administrator without the `ugc` section, an administrator with it, and a Super Admin.
- With only `UGC_ENABLED=true`, every route answers 401 without a session and 403 without the `ugc` section.
- Execution routes answer 403 `live_execution_disabled` on Vercel even with `UGC_LOCAL_EXECUTION=local`, and also when `UGC_LOCAL_EXECUTION` is unset.
- `UGC_PROVIDER_EXECUTION_ENABLED=true` turns local activation off, and live transports refuse without it.
- The scheduler, dispatcher and retention cleanup routes are refused by default. With the scheduler and dispatcher flags set, they still return `provider_execution_disabled`.
- `vercel.json` registers no UGC cron, no UGC variable is set in it, `.env.example` defaults every `UGC_*` flag to `false` (including `UGC_AI_COMPARISON_ENABLED`), and `server.js` starts no UGC scheduler.
- No provider request was made.

Before merging to `main`, confirm in the Vercel project `gxp-backend` that none of `UGC_ENABLED`, `UGC_PROVIDER_EXECUTION_ENABLED`, `UGC_LIVE_SYNC_ENABLED`, `UGC_CLASSIFICATION_ENABLED`, `UGC_AI_COMPARISON_ENABLED`, `UGC_SCHEDULER_ENABLED`, `UGC_DISPATCHER_ENABLED` and `UGC_RETENTION_CLEANUP_ENABLED` is `true`, and that `UGC_LOCAL_EXECUTION` is unset. Rollback is a revert of the pull request, or Vercel's instant rollback to the previous production deployment. The change adds only new `ugc_*` collections and runs no migration or index script.

## Local development

Run one backend and one frontend.

Normal development, using the existing local configuration:

```sh
cd GuideXpert-Backend && npm run dev
cd GuideXpert-Frontend && npm run dev
```

UGC against the Atlas-hosted validation database:

```sh
# 1. Isolated operational API on 127.0.0.1:5119.
#    Uses MONGODB_URI from .env, forces database ugc_validation,
#    sets UGC_ENABLED=true and UGC_LOCAL_EXECUTION=local, and leaves
#    UGC_PROVIDER_EXECUTION_ENABLED / scheduler / dispatcher unset.
cd GuideXpert-Backend && npm run dev:ugc-validation

# 2. The same frontend, proxied only to that API
cd GuideXpert-Frontend && npm run dev:ugc-local
# Open http://localhost:5173/ugc/admin/login
```

Do not point the normal `npm run dev` backend at `ugc_validation`. Production continues to use database `test`. The isolated launcher is the only supported way to run against validation data.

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

Phase 6D.1 is complete. Details are in `docs/ugc/PHASE_06D_FUNCTIONAL_ADMIN_OPERATIONS.md`.

The invalid operation stayed cancelled: request `6b110a21490f74fc9e0b0311`, synchronization `6b110a21490f74fc9e0b0313`, reason `authorization_missing_historical_exposure`. The replacement request `6b110f089b3c18da2cffaf39` and synchronization `6b110f089b3c18da2cffaf3b` completed for `___venkat.__.32`. Authorization `phase-6d-local-ui-replacement-01` is consumed. Profile run `1Ohbx5jXgdpM0qzlS` settled at $0.001193. Content run `MokI5VWyC7lg9Lth0` settled at $0.00204. The 3 December budget settled $0.003233. Apify usage moved by about $0.003243 and $4.993405 of included credit remained. The historical $0.50 reservation is unchanged.

The new observation matches the previous one on followers (642), following (395), reported posts (10), collected items (5), likes (854), and comments (24). The one reel view count moved from 14,892 to 14,893. No new content was discovered. Account snapshots are 3 and content snapshots are 15. The workspace shows the successful synchronization at 3 Dec 2026, 12:18 pm and still shows the earlier cancelled attempt. Financial amounts stay withheld.

`UGC_PROVIDER_EXECUTION_ENABLED` was not set. Cron was not registered. YouTube and Gemini were not called. Nothing was committed, pushed, or deployed.

## Phase 6E

`docs/ugc/PHASE_06E_AUTOMATIC_SYNCHRONIZATION.md` records the recurring scheduler and dispatcher. The routes can reserve and resume an Instagram occurrence only behind a closed production gate. `vercel.json` was not changed. The recurring pilot was not issued. No Actor run was submitted in this phase. The historical $0.50 reservation is unchanged.

Isolated results: scheduled synchronization 6 passed, operation binding 9 passed, operational controls 6 passed, synchronization 13 passed, local admin operations 5 passed, production safety 11 passed, and frontend operations 9 passed. A no-work schedule exit finished in under one second.

## Phase 6E.2

`docs/ugc/PHASE_06E2_HISTORICAL_PERFORMANCE_ANALYTICS.md` records the integrated local check. The isolated API on `127.0.0.1:5119` was restarted and serves the historical routes. `http://localhost:5173` proxies only to that port. The original Phase 6E daily proposal, `15 2 * * *`, remains the historical record. The proposed production cron stays `30 0,10 * * *` plus `*/5 * * * *`. The dispatcher reuses the scheduler for one leftover eligible account during an open window. `vercel.json` was not changed.

`phase-6e-instagram-recurring-pilot` is still unissued. `phase-6e2-instagram-twice-daily-pilot` is authorization `6b114c6fb156551f2fae2945`, active until `2026-12-10T11:03:11.591Z`, with three occurrences remaining. The global daily cap stays $0.50. This authorization alone uses a $1.00 account cap and a $1.00 provider allowance. The two unknown charges were not modified. No provider was called. Additional paid spend is ₹0.

The live pages, without the fixture flag, show followers 642 to 642, following 395, 10 provider-reported posts, 5 collected items, 854 likes, 24 comments, and reel `3930219418973018757` views 14,892 to 14,893. The last full-collection execution started at `2026-12-03T06:48:21.607Z`. Ten hours later is after the afternoon window, and this IST day already has two full starts, so the earliest eligible collection is `2026-12-04T00:30:00.000Z` (4 December 2026, 06:00 Asia/Kolkata). Local watcher process `60192` is waiting for that slot.

## Phase 6F

`docs/ugc/PHASE_06F_INFLUENCER_ONBOARDING.md` records the live onboarding. `sushma_journal` is creator `6b117aa36bd5ca017566d604` and account `6b117aa36bd5ca017566d607`, verified as Instagram account `80086680755`. The only new execution is `6b117aeab34f98b673052d0b`, Actor run `iZL3RWz63glrrvoZn`, settled at $0.0005. The initial $0.50 collection is pending because provider day `2026-12-03` has settled $0.003733 and 4 December belongs to the pilot. The next non-conflicting provider day is `2026-12-05T00:00:00.000Z` (5 December 2026, 05:30 IST). The local grant now includes `verify_accounts` with `request_synchronization` and `manage_schedules`. No recurring authorization exists for the new account. Watcher `60192` and API `2856` were not restarted. Additional paid spend is ₹0.

## Phase 7

`docs/ugc/PHASE_07_CONTENT_INTELLIGENCE.md` records the offline pass. One canonical content item gets one classification attempt. Later metrics, captions, model ids, and collaborator associations reuse the stored row. The operational adapter is OpenAI `gpt-6-luna` through the Responses API, with strict JSON, `store: false`, no retries, and no fallback. Live execution is disabled. Gemini stays inactive, and its $0.025821 reservation is unchanged and is not a confirmed charge. The proposed monthly planning figure is ₹150 and is not spend authorization. Genre coverage, the genre workspace, discovery, content classification, and comparison read stored rows. `rankings.overall` stays unsupported.

Current isolated API PID `6786` on `127.0.0.1:5119` uses Atlas `ugc_validation`. Instagram watcher PID `13295` uses the same Atlas database (`no_work`, `nextEligibleAt` `2026-12-04T00:30:00.000Z`). Authorization `6b114c6fb156551f2fae2945` still has `continuationApproved` false. Policy `6b106667e33feb5b1b73e276` still has `nextEligibleAt` `2026-12-04T00:30:00.000Z`. `sushma_journal` remains creator `6b117aa36bd5ca017566d604` / account `6b117aa36bd5ca017566d607`, verified and never synced for collection. The five Instagram classifications and attempts remain unchanged after real multimedia validation. Media download, transcription, and multimodal live inference stay disabled. Local validation FFmpeg/FFprobe are staged at `.ugc-validation/bin` and are resolved by the media binaries helper; they are not on the Mac PATH. `UGC_CLASSIFICATION_ENABLED`, `UGC_AI_COMPARISON_ENABLED`, `UGC_MEDIA_DOWNLOAD_ENABLED`, and `UGC_TRANSCRIPTION_ENABLED` remain false. Do not send another classification, comparison, or transcription request.

Isolated results this pass: multimedia 16, classification 13, Instagram normalize 9, providers 9, ingestion 11, content persistence 11, onboarding 12, and production safety 11 passed. Real synthetic FFmpeg benchmarks for 15–180 s completed with full temporary cleanup. Authenticated genre-review UI was not rechecked because no valid local session file was available; the isolated API answered `401` on the genre route without a bearer token.

Media-reference root cause: the approved Actor does return `videoUrl` (and can return carousel children); `stripInstagramPayload` removed them before persistence. `captureMediaHandoffFromRaw` now captures permitted references before that strip into a short-lived local handoff keyed by canonical platform content id. Signed URLs are not written to `ugc_content` or public APIs. Visual formats no longer enqueue caption-only permanent classification while media is pending.

First end-to-end multimedia classification is blocked by **NO ELIGIBLE NEW CONTENT**: `ugc_content` still has only the five already-classified Instagram items. The only reel (`3930219418973018757`, 29.133 s) is already finalized and must not be reopened. Next pilot collection remains `2026-12-04T00:30:00.000Z`.

### Detailed content intelligence UI/API (3 December 2026, offline)

Prompt `ugc-genre-prompt-2` with additive optional intelligence fields on schema `ugc-classification-1` / taxonomy `ugc-genres-1`. Prepared `max_output_tokens` is 1024; text-only max about $0.000712. Human review can correct intelligence fields with audit + lock and zero AI. Library/detail/discovery/coverage APIs and ContentPage / GenreWorkspace / Content Library / GenreCoverage surfaces read the richer stored fields. Watcher PID 60192 was not reloaded. The five stored classifications were not reopened. No live OpenAI / Apify / Gemini / YouTube call. No commit/push/deploy.

### Proposed multimodal authorization update (3 December 2026)

`.ugc-validation/proposed-multimodal-authorization.json` for `ugc-first-multimodal-reel-1` uses combined reservation **$0.0071**, `maxOutputTokens` **1024**, one ≤30 s reel, ≤4 frames, one `gpt-transcribe` only when necessary, one `gpt-6-luna` classification, retries 0, fallback disabled, `store: false`, and all detailed intelligence fields in that single classification request.

### Owner approval gate result (3 December 2026)

Owner approved conditional single-use `ugc-first-multimodal-reel-1` at **$0.0071**. Trusted gate `scripts/ugcFirstMultimodalReelOnce.js` connected to media-handoff peek/claim and ran once against `ugc_validation` (now Atlas-hosted via `MONGODB_URI`).

**Financial reconciliation:** earlier loose figure **$0.007027** used 3 frames plus an inflated **$0.006** transcription planning line. Authoritative bound for this approval uses official `gpt-transcribe` **$0.0045**/min, ≤4 frames at 1.46×, 1600 text tokens, 1024 output, and 30m cache-write on all input: expected ≈ **$0.005710**, maximum ≈ **$0.005884**, headroom ≈ **$0.001216** under $0.0071. Exposure is bounded; gate did not stop for finance.

**Execution result:** `NO_ELIGIBLE_NEW_CONTENT`. Instagram content still 5/5 with classifications and attempts. No usable non-expired media handoff. Authorization status `owner_approved_unused` / `armed: true` / `executed: false`. Spent **$0**. Provider requests **0**. Result file: `.ugc-validation/first-multimodal-reel-1-result.json`. Five existing classifications and attempts preserved. Watcher PID 60192 not restarted. Pilot authorization unchanged. Recurring classification not enabled. After Dec 4 collection creates a new reel handoff, re-run the once-script before handoff expiry.

## Phase 8

`docs/ugc/PHASE_08_AI_COMPARISON_INTELLIGENCE.md` records the offline pass and authenticated operational acceptance on Atlas `ugc_validation` via `MONGODB_URI`. The Phase 5C workspace supports discovery add-to-compare, campaign objectives, explicit Generate AI Comparison, history, and outdated indicators. Backend module `services/ugc/comparison/ai/` adds attempt/report collections, fingerprint cache/reuse, and the dedicated `openai-comparison` ledger. `UGC_AI_COMPARISON_ENABLED` remains false. Operator permission `request_ai_comparison` is required for POST AI/refresh and is not granted. Live OpenAI comparison was not submitted. Conservative max estimated exposure per comparison is about $0.002524.

Operational acceptance (3 December 2026): authenticated UI validated as `ugc-local-operator` on `/ugc/admin/comparisons`; screenshots in `docs/ugc/screenshots/phase-08/`. Watcher PID `13295` uninterrupted. Isolated API listener PID `18390` on `:5119` (reloaded earlier only to expose Phase 8 routes). Zero openai / openai-comparison provider executions. Inventory blocker: only `account:6b0d9c7f6485dc04190f76c8` (`___venkat.__.32`) has associated collected content; `account:6b117aa36bd5ca017566d607` (`sushma_journal`) is verified with one metric snapshot but zero associations for compare. First-live approval text prepared and left unsent. Stopped before paid inference.

Isolated results: AI comparison 12, comparison engine 8, comparison API 2, production safety 11, content intelligence 9 passed; frontend ComparisonPage + workspace 7 passed; `npx vite build` succeeded.

### Pre-push remediation (3 December 2026)

Local `main-synced` rebased onto live GitHub `main` (`9132a4e`). `data/jeeMockTestResults.json` added to `.gitignore` (student PII). `.env`, `.ugc-local-credential`, `.ugc-validation/`, and UGC screenshots remain ignored. `.env.example` documents scheduler/dispatcher/retention/scheduled-production flags as `false`. Production safety **11/11**, disposable DB guard, AI comparison, and scheduled-sync tests re-passed; frontend `npm run build` succeeded. No commit or push in this remediation. Phase 6E–8 remains in the working tree for a selective manual commit that excludes secrets and PII. Do not register UGC Vercel crons. Keep all `UGC_*=true` execution flags unset in Vercel.

## Production Vercel integration (functional UGC)

Code-level blockers for a functional UGC deploy on the existing Vercel production site are resolved in the working tree (not auto-committed):

- Scoped DB routing: `UGC_SCOPED_VALIDATION_DB=true` keeps app data on the URI database (`test`) and binds UGC models to `ugc_validation` via `mongoose.useDb`.
- Production activation: `executionActivation` = local **or** production (Vercel + provider flag + `UGC_WATCHER_HANDOVER=released` + scoped DB).
- Live Instagram engine/onboarding factory, financial admits for classification / multimedia / AI comparison, packaged FFmpeg, registered `ugc-schedule` / `ugc-dispatch` crons (still fail-closed until schedule gate flags), same-invocation media handoff path, OpenAI classification pass on dispatch when admitted.
- Gemini and unapproved YouTube stay disabled. No automatic AI comparisons. No provider fallback. No unauthorized retries.
- Operator grants remain required for chargeable actions; Super Admin can issue them via `PUT /api/admin/ugc/operator-grants/:adminId`.

**Local watcher handover (before cloud schedule):** stop `ugcLocalPilotWatch` / confirm no armed local process → set `UGC_WATCHER_HANDOVER=released` on Vercel only after local stop → enable schedule/dispatch flags. Local watcher refuses to arm when handover is `released`.

Controlled testing defaults: `UGC_MAX_INFLUENCERS=2`, content limit 5, dispatch batch 1, `UGC_MULTIMEDIA_QUOTA=1`, AI comparison only on explicit user request with separate approval flags.

Owner configures final Vercel env, pushes to `main`, and begins controlled functional testing. Do not commit/push from the agent session.

## Next phase

Owner-driven controlled functional testing on Vercel production after env configuration and push. Keep Gemini and YouTube derived analytics off. Do not enable automatic AI comparisons or automatic reclassification. After local watcher stop and handover, cloud twice-daily sync may run under free Apify credits only.
