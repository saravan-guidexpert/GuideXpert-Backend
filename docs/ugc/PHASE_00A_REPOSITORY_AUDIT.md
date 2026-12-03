# Phase 0A — Repository and Infrastructure Audit

Status: inspection complete. This document records what was read in the local GuideXpert repositories on 29 November 2026. It does not approve APIs, production capacity, or later phases.

No application code, authentication, cron schedules, environment files, database data, or deployment configuration was changed. No paid API request was sent. No production database was opened.

Verification labels used below:

- **VERIFIED** — directly supported by inspected code or an executed local check.
- **PARTIALLY VERIFIED** — some local evidence exists; an external check is still required.
- **NOT VERIFIED** — requires dashboard, billing, or credential evidence that was not available.
- **BLOCKED** — a demonstrated condition prevents verification or safe progression of that item.

## 1. Repository and architecture findings

### Repositories

| Item | Frontend | Backend |
| --- | --- | --- |
| Directory | `GuideXpert-Frontend` | `GuideXpert-Backend` |
| Git root | `/Users/venkatesh/Guidexpert/GuideXpert-Frontend` | `/Users/venkatesh/Guidexpert/GuideXpert-Backend` |
| Remote | `https://github.com/saravan-guidexpert/GuideXpert-Frontend.git` | `https://github.com/saravan-guidexpert/GuideXpert-Backend.git` |
| Checked-out branch | `main` | `feat/support-email-ambiguous-subscription-recovery` |
| HEAD | `aa2fa725cbf933e32110de88cbada556603947dd` | `c531014d39a926abceb093f94702fc2084f24e27` |
| HEAD subject | Rename the Quora and Reddit prompt section and add it to Manage Admins. | feat(support-email): finish the mailbox-to-ticket flow without Google Sheets |
| Tracking | `origin/main` | no upstream shown |
| Working tree | clean | dirty; see list below |

The parent folder `/Users/venkatesh/Guidexpert` is not a git repository. Both product repositories were accessible.

The backend checkout is not `main`. Local `main` is `8defc8f`, reported as ahead 4 and behind 59 relative to `origin/main`. That divergence was not reconciled. Other local branches exist in both repositories and were not checked out.

### Uncommitted backend work (pre-existing, not modified)

Modified:

- `constants/adminSectionKeys.js`
- `controllers/answerStudioController.js`
- `controllers/studentResourceController.js`
- `models/EmailIngestionPolicy.js`
- `routes/adminRoutes.js`
- `routes/answerStudioRoutes.js`
- `routes/jeeMainMockTestRoutes.js`
- `routes/supportEmailAdminRoutes.js`
- `server.js`
- `services/answerStudio/constants.js`
- `services/supportEmail/adminDashboardService.js`
- `services/supportEmail/mailboxScopeService.js`
- `services/supportEmail/pipelineService.js`
- `services/supportEmail/processingConfig.js`
- `services/supportEmail/singleEmailTestService.js`
- `test/answerStudioAuthorization.test.js`
- `test/answerStudioPrompts.test.js`
- `test/studentResources.test.js`
- `test/supportEmailSingleTest.test.js`
- `utils/msg91Service.js`
- `utils/otpRepository.js`

Untracked (existing before this audit):

- `controllers/jeeMockTestResultController.js`
- `data/jeeMockTestResults.json`
- `middleware/requireAnswerStudioAccess.js`
- `models/JeeMockTestResult.js`
- `models/JeeMockTestResultActivity.js`
- `models/JeeMockTestResultSession.js`
- `scripts/importJeeMockTestResults.js`
- `services/jeeMockTestResults/`
- `services/supportEmail/activationTime.js`
- `services/supportEmail/ingestionPolicyService.js`
- `test/jeeMockTestResults.test.js`
- `test/jeeMockTestResultsApi.test.js`
- `test/supportEmailPolicy.test.js`

This audit adds only `docs/ugc/PHASE_00A_REPOSITORY_AUDIT.md`.

### Proposed branch strategy

Do not create or switch branches in the current backend working tree. A checkout would risk the uncommitted support-email, Answer Studio, and JEE mock-test work.

When implementation is authorized:

- Frontend: branch from current `main` (`aa2fa725cbf933e32110de88cbada556603947dd`). That tree is clean.
- Backend: use a separate git worktree. Do not branch from `feat/support-email-ambiguous-subscription-recovery`. The owner must name the integration base first, because local `main` and `origin/main` have diverged.
- Keep this audit file out of the support-email change set.

### Package managers, runtimes, and commands

Both repositories use npm and a `package-lock.json`. No `engines` field, `.nvmrc`, or `.node-version` file was found. The local interpreter used for checks was Node `v24.21.0` and npm `11.19.0`. The Vercel Node runtime is **NOT VERIFIED**.

| | Frontend | Backend |
| --- | --- | --- |
| Package name | `frontend` `0.0.0`, `"type": "module"` | `backend` `1.0.0`, `"type": "commonjs"` |
| Dev | `vite` | `nodemon --config nodemon.json server.js` |
| Build | `vite build` | no build script; Vercel runs `server.js` through `@vercel/node` |
| Start | `vite preview` | `node server.js` |
| Test | `node --test` on `src/**/*.test.js` | `npm test` aliases to `test:whatsapp-all` |
| Lint | `eslint .` | no lint script |
| Stack observed | React 19, React Router 7, Vite 7, Tailwind 4 | Express 5.2.1, Mongoose 9.1.5 |

### Layout

Frontend source lives under `src/` with `components/`, `contexts/`, `pages/`, `services/`, `utils/`, `constants/`, and `hooks/`. There is no `docs/` directory.

Backend layout is `server.js`, `config/`, `constants/`, `controllers/`, `middleware/`, `models/` (146 model files), `routes/` (64 route files), `services/` (feature folders including `ai/`, `analytics/`, `answerStudio/`, `chatbot/`, `crm/`, `supportEmail/`), `utils/`, `scripts/`, `test/` (185 `*.test.js` files), and `docs/`. Existing phase audits live under `docs/`, for example `docs/support-email-automation/PHASE_0_AUDIT.md`. This file follows that convention.

### Deployment configuration

- Frontend `vercel.json`: cache headers and rewrites. `/api/:path*` is rewritten to `https://gxp-new-backend.vercel.app/api/:path*`. SPA fallback sends other paths to `/index.html`. No crons.
- Frontend `.vercel/project.json` project name: `gxp-frontend`.
- Frontend Vite default proxy target (`vite.config.js`): `https://guide-xpert-backend.vercel.app`.
- Frontend `.env.example` documents `VITE_API_URL=https://guide-xpert-backend.vercel.app/api`.
- Backend `vercel.json`: one Node build of `server.js`, `maxDuration` 60, `includeFiles` for `assets/**` and `data/rankPredictor/**`, `NODE_ENV=production`, and the cron list in section 5.
- Backend `.vercel/project.json` project name: `gxp-backend`.

Three API hostnames appear in local config: `gxp-new-backend.vercel.app`, `guide-xpert-backend.vercel.app`, and the Vercel project `gxp-backend`. Which hostname currently serves production is **NOT VERIFIED**.

### Application shape

`server.js` loads dotenv, builds one Express app, applies CORS and a 15 MB JSON body limit, then connects MongoDB per request through `connectDB()` except for `/api/health`, exact Microsoft Graph validation handshakes, and public blog GETs. Routes are mounted explicitly. The process listens only when the file is the main module. Vercel imports the exported app.

There is no separate controller framework. Controllers, route modules, and `services/<feature>/` folders are the module boundary. Request validation is hand-written. No Zod, Joi, or express-validator dependency is present. The global error handler in `server.js` logs through `logDbError` and returns a generic 500, or 503 for transient Mongo errors.

Logging is `console.log`, `console.warn`, and `console.error`, sometimes as a JSON string (`cron_auth_failed` in `routes/cronRoutes.js`). There is no application-wide correlation-id middleware.

## 2. Frontend and backend reuse opportunities

### Backend module location (do not create it in this phase)

The isolated UGC module should follow the support-email and Answer Studio mounts, which are registered in `server.js` before the catch-all `app.use('/api/admin', adminRoutes)`:

- Route module: `routes/ugcAdminRoutes.js`
- Mount: `/api/admin/ugc` with `requireAdmin` plus a UGC section gate
- Services: `services/ugc/`
- Models: `models/` files prefixed for UGC, with indexes created by an explicit script, not by remote `autoIndex`
- Constants: `constants/` only for the new section key

Do not add UGC handlers to `controllers/adminController.js`, `routes/influencerRoutes.js`, or `routes/leadInsightsRoutes.js`.

`routes/influencerRoutes.js` manages influencer UTM links and analytics. `routes/leadInsightsRoutes.js` serves chatbot lead intelligence and is mounted at `/api/admin/lead-insights`. A repository-wide search found no Apify client and no string `Lead Workspace`. Those modules are not an Apify integration.

### Frontend workspace

`/ugc-admin` does not exist. Admin pages are children of `/admin` in `src/App.jsx`, wrapped by `ProtectedAdmin` and `AdminLayout`. Nested shells already exist at `/admin/support-email` and `/admin/whatsapp-ops`. The CRM product workspace is a separate route tree with its own session (`/crm`), which UGC should not reuse.

A separate UGC workspace can be a sibling route that still uses the existing admin JWT:

- Guard it with `ProtectedAdmin` from `src/App.jsx`.
- Give it its own layout instead of inserting UGC items into the counsellor sidebar in `src/components/Admin/AdminLayout.jsx`.
- Call the API through `adminRequest` in `src/utils/adminApi.js`, or a thin UGC client that uses the same token helper.
- Reuse Tailwind, `recharts` (already used by CRM workspace charts), and the loading/error object returned by `adminRequest` (`success`, `message`, `status`).
- There is no shared data-grid package. CRM has local `DataTable` components under `src/pages/admin/crm/workspace/workspaceUi.jsx` and `src/pages/crm-demo/CrmKit`. Copy the pattern later; do not import the CRM table into UGC if that couples the workspaces.
- `react-toastify` is mounted in the BDA layout (`src/components/bda/BdaLayout.jsx`), not as a global admin notification system.
- State is React context plus `localStorage`. No Redux, Zustand, or React Query dependency is declared.

If the route is later nested under `/admin`, `AdminLayout` must learn the path. Today a non-super-admin is redirected unless `currentPath` is in `allowedPaths` or one of the hard-coded prefixes around lines 307–321 of `AdminLayout.jsx`. A UGC URL that is omitted there will bounce. That check is presentation only. API authorization has to be separate.

## 3. Authentication and RBAC findings

**VERIFIED** from `middleware/requireAdmin.js`, `models/Admin.js`, `controllers/adminController.js`, `controllers/adminUserController.js`, `middleware/requireAdminSection.js`, `middleware/requireSuperAdmin.js`, and `src/contexts/AuthContext.jsx`.

- Admin auth is a bearer JWT. `requireAdmin` verifies `Authorization: Bearer` with `ADMIN_JWT_SECRET`, loads `Admin` by `decoded.adminId`, and sets `req.admin`.
- Login (`controllers/adminController.js`) signs `{ adminId }` with `ADMIN_JWT_EXPIRES_IN` or a 24 hour default. The token is stored in `localStorage` under `guidexpert_admin_token`. The user record, including `isSuperAdmin` and `sectionAccess`, is stored under `guidexpert_admin_user`.
- `ProtectedAdmin` checks only that a non-expired token exists. It does not check a section.
- Roles on `Admin` are `isSuperAdmin` plus `sectionAccess: [String]`. There is no separate permission collection.
- `requireAdminSection(sectionKey)` allows super admins through and otherwise requires the key in `sectionAccess`. Its comment states that frontend navigation is not consulted.
- `requireSuperAdmin` checks `req.admin.isSuperAdmin === true`.
- `adminUserController.normalizeSectionAccessList` drops any section key that is not in `constants/adminSectionKeys.js`. A future `ugc` key will be discarded on create/update until it is added there and in `src/constants/adminSectionAccess.js`.
- Super admins bypass section gates. Phone login for a privileged number calls `ensurePrivilegedAdmin` (`utils/privilegedAccess.js`), which creates or promotes that user to `isSuperAdmin: true`. The login response then returns `isSuperAdmin: true`. That is an existing privilege path, not a UGC-specific one.
- Counsellor, BDA, webinar, one-on-one counselor, and CRM users have separate JWT/session middleware (`requireCounsellor`, `requireBda`, `requireCrmSession`). They are not the right principal for the UGC admin panel.
- CRM permission changes can be written through `services/crm/auditService.js` and `models/CrmAuditLog.js`. Support email has `models/SupportEmailAuditLog.js`. There is no global admin-audit middleware on every `/api/admin` route.

### How independent UGC permissions can be added in Phase 2

Add one section key, gate the new mount with `requireAdmin` and `requireAdminSection`, and register the key in both section lists before any admin-management UI offers it. Do not grant UGC by reusing `leads`, `lead-intelligence`, `influencer-tracking`, or `consultancy-crm`. Do not put UGC routes on the generic `/api/admin` router without the section gate. Support email is the closest existing pattern: `server.js` mounts `/api/admin/support-email` with `requireAdmin`, and `routes/supportEmailAdminRoutes.js` applies `requireSupportEmailAccess` per route, with recovery kept behind `requireSuperAdmin`.

### Privilege and cross-module risks

- A UGC admin token is a GuideXpert admin token. Isolation is only the section middleware on each route. One ungated route exposes that module to every authenticated admin.
- Super-admin and privileged-phone users will see UGC without a section grant. That matches current platform behavior. If UGC must be denied to those accounts, the current `isSuperAdmin` bypass cannot be reused unchanged. That would be a later, explicit decision. This audit does not change it.
- Frontend hiding is not sufficient. `AdminLayout` redirects unknown admin paths for non-super-admins, but the API remains available to any valid admin JWT if the route only uses `requireAdmin`.
- `requireAdmin` places the full Mongoose admin document, including the password hash, on `req.admin`. Existing pattern. UGC handlers must not return `req.admin` wholesale.
- Cron authentication is a shared secret, not an admin JWT. A cron secret must not be accepted as a UGC admin session.

## 4. MongoDB and connection-management findings

**VERIFIED** in `config/db.js`, `config/mongooseSafety.js`, `utils/mongoConnectionGate.js` (used by `db.js`), and `test/mongoReliability.test.js`.

- ODM is Mongoose. `connectDB` is cached. If `readyState === 1`, it returns the existing connection. Concurrent callers share one connect attempt through `createConnectionGate`. A live client is given `serverSelectionTimeoutMS` to recover before it is closed and replaced. The comment in `db.js` says replacing a client immediately leaks pools on Mongoose 9.
- Driver options are frozen: `maxPoolSize` 10, `minPoolSize` 0, `maxIdleTimeMS` 30 seconds, `serverSelectionTimeoutMS` 12 seconds, `socketTimeoutMS` 45 seconds, `connectTimeoutMS` 15 seconds, `waitQueueTimeoutMS` 10 seconds, `bufferTimeoutMS` 20 seconds. The unit test asserts `maxPoolSize === 10`.
- The comment in `db.js` says this pool was chosen because an M10 cap of 1500 connections would be exhausted if each warm isolate used the driver default of 100. That is a design note. Current Atlas tier, connection count, CPU, storage, and backup status are **NOT VERIFIED**.
- Production without `MONGODB_URI` throws. Non-production falls back to `mongodb://localhost:27017/guidexpert`. `MONGODB_URI_FALLBACK` is used only after an Atlas whitelist failure, and only when the fallback is non-Atlas. The production database name is **NOT VERIFIED**.
- `mongooseSafety.js` forces `autoIndex: false` for any non-local URI unless `ALLOW_REMOTE_AUTO_INDEX=1`. The file comment says a previous run built indexes against production as a side effect. Index creation is expected to be an explicit script. Examples: `scripts/ensureSupportEmailIndexes.js`, `scripts/ensureWhatsAppReminderJobUniqueIndex.js`, and `docs/CRM_RATE_LIMIT_INDEX_RUNBOOK.md`.
- TTL examples exist: `models/JeeMockTestResultSession.js` and `models/SupportEmailWebhookEvent.js` index `expiresAt` with `expireAfterSeconds: 0`. Support-email attachment retention is a cron route, not a global retention service.
- Transactions are used for CRM mutations (`utils/crmMutation.js` calls `mongoose.startSession()` and `withTransaction`). They are not the default write path.
- Atomic claim/lease patterns already exist and are the relevant precedent for a MongoDB job queue:
  - `services/whatsappReminderJobDispatcher.js` claims with `findOneAndUpdate`, `claimToken`, and `leaseExpiresAt`.
  - `models/SupportEmailProcessingJob.js` indexes `{ state, nextAttemptAt, priority }` and `leaseExpiresAt`.
  - `models/EmailSyncCursor.js` and `models/GraphSubscriptionOperation.js` use lease expiry for single-flight work.
- Audit collections exist for CRM and support email. There is no general UGC audit collection.
- Backup documentation is procedural, not evidence of a current backup. `docs/CRM_RATE_LIMIT_INDEX_RUNBOOK.md` tells the operator to take a backup before an index build. Support-email audits discuss backup growth. No restore drill result was found.

### Suitability and risks for a future UGC workload

The connection helper is suitable for additional serverless routes if UGC uses the same `connectDB` and keeps pools at the existing size. It is not suitable to raise `maxPoolSize` for UGC alone.

Risks, from the code rather than from Atlas metrics:

- Eight production crons already fire every minute against the same function (section 5). Each warm isolate can hold 10 sockets. Overlapping crons plus API traffic can approach the cluster connection limit. The numeric limit itself is **NOT VERIFIED**.
- UGC snapshots and raw scraper payloads stored in the same database will grow backups. There is no existing media-retention policy that applies to Instagram or YouTube payloads.
- Expensive aggregations already have a time bound in analytics (`maxTimeMS` referenced from `db.js` and `ANALYTICS_MAX_TIME_MS`). A UGC dashboard aggregation needs its own `maxTimeMS`. Nothing in the current models provides it.
- Remote index builds must stay behind an explicit script. Loading a new Mongoose model on Vercel must not enable `autoIndex`.

## 5. Vercel and cron inventory

`GuideXpert-Backend/vercel.json` is the only cron definition. The frontend `vercel.json` has none. Every scheduled path is implemented in `routes/cronRoutes.js` and mounted at `/api/cron` in `server.js`.

Authentication for scheduled routes is `verifyCronSecret`: the request must match `GUIDEXPERT_CRON_SECRET` or `CRON_SECRET`, supplied as `?key=`, `x-cron-key`, or `Authorization: Bearer`. Comparison uses `Array.includes` in `utils/cronSecret.js` (not a constant-time compare). If neither secret is set, the route returns 500.

`/api/cron/health` has no secret check.

The function `maxDuration` is 60 seconds for all of `server.js`. No per-route memory setting is present. Actual execution duration, memory use, and billing are **NOT VERIFIED**.

| Cron name | Endpoint | Schedule | Responsibility | Authentication | Relevant risks |
| --- | --- | --- | --- | --- | --- |
| send-reminders | `/api/cron/send-reminders` | `*/1 * * * *` | Dispatch due `pre4hr` WhatsApp reminder jobs | Cron secret | Shares the one-minute burst and the 60s function limit |
| send-meetlinks | `/api/cron/send-meetlinks` | `*/1 * * * *` | Dispatch due `meet` jobs | Cron secret | Same |
| send-30min-reminders | `/api/cron/send-30min-reminders` | `*/1 * * * *` | Dispatch due `30min` jobs | Cron secret | Same |
| retry-whatsapp | `/api/cron/retry-whatsapp` | `*/1 * * * *` | Retry WhatsApp batch plus stale reconciliation | Cron secret | Same; writes `MessagingCronRun` |
| send-iit-reminders | `/api/cron/send-iit-reminders` | `*/1 * * * *` | Dispatch IIT reminder kinds | Cron secret | Same |
| send-guidance-reminders | `/api/cron/send-guidance-reminders` | `*/1 * * * *` | Repair then dispatch guidance reminders | Cron secret | Same; repair limit 200 inside the handler |
| send-iit-telugu-sms | `/api/cron/send-iit-telugu-sms` | `*/1 * * * *` | Dispatch IIT Telugu SMS jobs | Cron secret | Same |
| process-chatbot-inbound | `/api/cron/process-chatbot-inbound` | `*/1 * * * *` | Replay pending chatbot inbound and expire stale handoffs | Cron secret | Same |
| support-email-reconcile | `/api/cron/support-email-reconcile` | `*/15 * * * *` | Support-email reconciliation with `batchBudgetMs: 45000` | Cron secret | 45s budget inside a 60s function |

Routes that exist in `cronRoutes.js` but are **not** in `vercel.json`:

| Endpoint | Responsibility | Authentication |
| --- | --- | --- |
| `/api/cron/osvi-outbound-due` | Process up to 50 pending OSVI calls | Cron secret |
| `/api/cron/analytics/evaluate-alerts` | Evaluate analytics alerts | Cron secret |
| `/api/cron/analytics/daily-report` | Generate the daily analytics report | Cron secret |
| `/api/cron/support-email-retention` | Attachment retention; dry-run unless `?execute=1` | Cron secret |
| `/api/cron/process-support-email` | Support-email processing batch | Cron secret |
| `/api/cron/health` | Returns a timestamp | None |

Whether an external scheduler calls the unscheduled routes is **NOT VERIFIED**. `utils/osviOutboundProcessor.js` can GET `osvi-outbound-due` with the secret in the query string. `server.js` can also loop local IIT, guidance, and Telugu SMS crons when `DEV_*_CRON_LOOP=1`, again with `?key=`.

Duplicate prevention for messaging crons is the job lease in the dispatcher, plus a `MessagingCronRun` row. The cron route itself does not take a collection-level lock before `startCronRun`. Two overlapping invocations can both start. The job claim is what stops double-send for reminder jobs. Support-email reconciliation relies on its own lease models.

Retry of a failed Vercel cron invocation is **NOT VERIFIED**. The code records failure on `MessagingCronRun` for the messaging jobs and returns 503 for transient Mongo errors via `cronFailurePayload`. It does not requeue the cron HTTP call.

Preview versus production cron configuration is **NOT VERIFIED**. `vercel.json` sets `NODE_ENV=production` for the backend build and does not define cron environment filters.

### Coexistence with a future UGC scheduler

Add a new path under `/api/cron` and a new `crons[]` entry. Do not edit the nine existing schedules. Keep each UGC invocation inside the 60 second function limit by claiming a small MongoDB batch, using the same lease style as `whatsappReminderJobDispatcher.js`. A one-minute UGC cron would collide with the eight existing one-minute jobs on CPU, connections, and duration. A coarser schedule is the safer coexistence choice, but the schedule must be chosen in a later phase and measured against Vercel cron quotas. Those quotas are **NOT VERIFIED** from this repository. `.env.example` comments mention a Vercel Pro plan; the billing plan was not opened.

## 6. Existing integration capabilities

### Apify

**VERIFIED absent.** Searches for `apify`, `APIFY`, and `Apify` across both repositories returned no matches. There is no Apify SDK, HTTP client, actor runner, run-id store, dataset reader, webhook, timeout wrapper, retry policy, usage ledger, or test.

Nothing from a Lead Workspace can be reused because that integration is not in the tree. UGC will need a new client. The approved actors remain `instagram-data-api/instagram-scraper` (primary) and `apify/instagram-scraper` (fallback). This audit did not call either actor.

### Google, YouTube, and Gemini

**PARTIALLY VERIFIED.**

- `googleapis` is a dependency. Usage found is Google Sheets (`config/googleSheets.js`, `utils/sheetsService.js`, `services/supportEmail/sheetsSyncService.js`) with scope `https://www.googleapis.com/auth/spreadsheets`. No YouTube Data API client, video resource, or `youtube.googleapis.com` call was found.
- YouTube strings in influencer and UTM controllers are channel labels for links, not the Data API.
- `openai` is a dependency. `services/ai/providers/OpenAiCompatibleProvider.js` posts to an OpenAI-compatible base URL from `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL`, with a separate college-comparison key. `.env.example` shows an NVIDIA-compatible example and an optional OpenAI example. It does not mention Gemini.
- `services/ai/embeddingService.js` defaults to `nvidia/llama-nemotron-embed-1b-v2` and 1024 dimensions. `services/chatbot/knowledgeVectorSearchService.js` runs Atlas `$vectorSearch` on the knowledge-base index `knowledge_vector_index`. That stack is for the chatbot knowledge base. Phase 9A must not reuse this index or the NVIDIA embedding model for UGC. The locked choice remains Gemini embeddings, later.
- Structured model-output checks exist for support email in `services/supportEmail/classificationSchema.js` (JSON parse plus an allow-list, `invalid_schema` on failure). That pattern can be copied. The provider behind it is still the OpenAI-compatible client, not Gemini.
- No Gemini SDK, model name, or API host is present.

### Media

`sharp`, `multer`, `jspdf`, and support-email temp files (`services/supportEmail/attachmentDownload.js` writes under `os.tmpdir()`) exist for posters, uploads, PDFs, and email attachments. No utility validates an Instagram or YouTube media URL, enforces a video duration cap, or downloads creator media. File-size limits that do exist (15 MB JSON body, poster SVG limits, support-email extraction bounds) do not cover UGC media.

### Spending controls

No Apify, YouTube, or Gemini spend ledger, daily cap, or kill switch was found. WhatsApp cron stats and `MessagingCronRun` count message outcomes. They are not an API budget. Support-email processing has a duration budget (`SUPPORT_EMAIL_MAX_DURATION_MS`, default 60000 in `services/supportEmail/processingConfig.js`). That is a time budget, not a currency budget.

## 7. Testing baseline and actual results

| Command | Working directory | Result |
| --- | --- | --- |
| `npm test` | `GuideXpert-Frontend` | Pass. 254 tests, 6 suites, 0 failed, 0 skipped, 0 cancelled. Duration about 349 ms. |
| `node --test test/mongoReliability.test.js` | `GuideXpert-Backend` | Pass. 11 tests, 4 suites, 0 failed, 0 skipped. Duration about 208 ms. |
| `node --check server.js` (and `config/db.js`, `routes/cronRoutes.js`) | First attempt used the frontend directory by mistake | Fail. `MODULE_NOT_FOUND` for `GuideXpert-Frontend/server.js`. Not a product defect. |
| `node --check server.js && node --check config/db.js && node --check routes/cronRoutes.js` | `GuideXpert-Backend` | Pass (`syntax-ok`). |

Frontend `npm test` reads local modules and source. It does not call the deployed API. `npm run test:ui` (Vitest) was not run. `npm run lint` was not run.

The backend `npm test` script runs `test/*.test.js` and `test/integration/suites/*.test.js`. That suite was **not** executed. Many files use `mongodb-memory-server`, which is local, but the full script also loads application modules that read the developer environment. It was left unrun so this audit could not open a configured Atlas URI or call a paid provider. The 185 backend test files and the integration harness (`test/integration/harness/db.js`, `WA_INTEGRATION_STUB`) are the existing baseline. Failures inside that suite, if any, were not observed and are not classified here.

No new failures were introduced. No existing failure was fixed.

Safe checks for a later phase, still without production or paid calls: frontend `npm test`, backend tests that construct `MongoMemoryServer` themselves and stub outbound HTTP, and `node --check` on touched backend files. Do not run `verify:iit-messaging:ping`, `check:whatsapp:production`, or any script that connects with `MONGODB_URI` or pings a cron URL.

## 8. Integration risks and external verification requirements

| Area | Existing capability | Reusable component | Missing capability | Risk | Future phase | Status |
| --- | --- | --- | --- | --- | --- | --- |
| Authentication | Admin bearer JWT, 24h default | `requireAdmin`, `AuthContext`, `adminApi` token storage | UGC-specific principal | UGC operators inherit a full admin token; section gate is mandatory | Phase 2 | VERIFIED |
| Permissions | `isSuperAdmin` plus `sectionAccess` allow-list | `requireAdminSection`, `adminUserController` key filter, `adminSectionAccess.js` | `ugc` key in both lists and on every UGC route | Unknown keys are stripped. Super admin and privileged phone bypass section checks | Phase 2 | VERIFIED |
| Admin routing | `/admin/*` inside `ProtectedAdmin` and `AdminLayout`; nested shells | `ProtectedAdmin`, `adminRequest`, Tailwind, `recharts` | `/ugc-admin` route and layout | Nesting under `/admin` without an `AdminLayout` prefix redirects non-super-admins | Phase 2 | VERIFIED |
| Database connection management | Cached Mongoose connect, pool size 10, remote autoIndex off | `config/db.js`, `mongooseSafety.js` | UGC models and explicit indexes | Extra cron isolates add sockets; snapshot growth; remote autoIndex must stay off | Phase 2+ | PARTIALLY VERIFIED |
| Vercel Cron Jobs | 9 scheduled jobs, shared secret, 60s function | `verifyCronSecret`, lease-style job claim | UGC cron entry and batch worker | One-minute collision with 8 existing jobs; duration cap 60s; quotas unknown | Later scheduler phase | PARTIALLY VERIFIED |
| Apify integration | None | None | Actor client, run id, dataset read, webhook, retries, spend ledger | No code to reuse; live actor access unknown | Later integration phase | VERIFIED absent |
| YouTube integration | Sheets client only; UTM label `youtube` | `googleapis` package is installed, not a YouTube client | Data API v3 client, quota accounting | Building on the Sheets client would call the wrong API | Later integration phase | VERIFIED absent |
| Gemini integration | OpenAI-compatible chat and NVIDIA embeddings | JSON schema check pattern in support-email classification | Gemini Flash client and response schema | Reusing `LLM_API_KEY` would not select Gemini | Later classification phase | VERIFIED absent |
| Job-state persistence | WhatsApp, SMS, support-email, and Sheets jobs with leases | Claim/`findOneAndUpdate` pattern, `MessagingCronRun` shape | UGC job collection | Copying a messaging job schema would mix products; overlap needs a new lease | Later job phase | VERIFIED pattern, UGC store absent |
| API spending controls | WhatsApp outcome counters; email time budget | Duration-budget idea in `processingConfig.js` | Currency or unit caps for Apify, YouTube, and Gemini | Uncapped retries can spend without a ledger | Later controls phase | VERIFIED absent |
| Media processing | `sharp`, `multer`, email temp files, PDF | Temp-directory cleanup pattern only as a reference | URL allow-list, size and duration limits for creator media | Email limits do not apply to UGC media | Later media phase | VERIFIED absent |
| Data retention | TTL on a few collections; email retention route not in `vercel.json` | TTL index pattern | UGC snapshot retention | Raw payloads will grow the cluster and backups | Later retention phase | PARTIALLY VERIFIED |
| Observability | Console logs, cron run documents, module audit collections, `/api/health` | `MessagingCronRun`, redaction helpers in `mongoRetry.js` | UGC correlation id, provider error record, alert | Cron health is unauthenticated; no Sentry in dependencies | Phase 2 | PARTIALLY VERIFIED |
| Testing | Node test runner, memory Mongo, frontend source tests | `test/mongoReliability.test.js`, frontend `npm test` | UGC tests with stubbed Apify, YouTube, and Gemini | Full backend `npm test` can load a real environment file | Each implementation phase | PARTIALLY VERIFIED |
| Deployment | Two Vercel projects, one Node function, SPA rewrite | Existing projects | Confirmed production hostname and cron headroom | Three different API hostnames in local config | Before any deploy | NOT VERIFIED |

### Security notes that affect Phase 2

- Cron secrets are accepted on the query string and are embedded in some outbound cron URLs. Access logs can capture them.
- `isValidCronSecret` is not constant-time.
- `/api/cron/health` is public.
- Privileged phone login promotes `isSuperAdmin`.
- Frontend authorization is a token check plus a navigation allow-list.

### Atlas, Vercel, and provider items that are NOT VERIFIED

Do not treat code comments as capacity measurements.

- Atlas cluster tier, region, connection limit, current connections, CPU, storage, index size, backup schedule, point-in-time restore, and network access list.
- Whether the comment in `config/db.js` that cites an M10 cap of 1500 still matches the cluster.
- Production database name.
- Vercel team plan, cron quota, observed duration and memory of the nine jobs, and which project is the production API (`gxp-backend`, `gxp-new-backend`, or `guide-xpert-backend`).
- Whether preview deployments run the same crons.
- Apify account, token storage, and permission to run the two approved actors.
- YouTube Data API project, key, and quota.
- Gemini Flash model id, key, and billing.
- Production git SHA compared with the local commits above.

## 9. Recommended UGC module boundaries

These are boundaries for a later phase. They were not created.

Backend:

- One mount, `/api/admin/ugc`, placed in `server.js` next to `/api/admin/support-email` and `/api/admin/answer-studio`, before `app.use('/api/admin', adminRoutes)`.
- `requireAdmin` then a dedicated section gate. Super-admin bypass stays as it is unless a later decision changes it.
- Services only under `services/ugc/`: scheduler claim, Apify client, YouTube client, Gemini classification, spend counters.
- Persistence in new collections. Do not store UGC runs on `WhatsAppReminderJob`, `SupportEmailProcessingJob`, or `MessagingCronRun` beyond the idea of a run log.
- Cron handler only claims due UGC jobs and returns inside the 60 second limit. It must not call Apify or Gemini for the whole account set in one invocation.
- Indexes through a reviewed script. `ALLOW_REMOTE_AUTO_INDEX` stays unset.
- Gemini Flash is a new provider. Do not point `OpenAiCompatibleProvider` at the existing `LLM_*` variables and call that Gemini. The knowledge-base vector index stays unused until Phase 9A.

Frontend:

- A separate workspace route, proposed as `/ugc-admin`, guarded by `ProtectedAdmin`, with its own layout.
- Reuse `getStoredToken` / `adminRequest` behavior and Tailwind. Do not mount UGC pages inside `AdminLayout`'s counsellor navigation.
- Do not import CRM session code. CRM is a different principal.
- Section visibility for any link that does live under `/admin` must be added to `getVisibleNavItems` and the path allow-list, and still enforced on the API.

Environment names that already exist and can be reused later: `MONGODB_URI`, `ADMIN_JWT_SECRET`, `ADMIN_JWT_EXPIRES_IN`, `GUIDEXPERT_CRON_SECRET` or `CRON_SECRET`. Names that do not exist and will be required before live calls: an Apify token, a YouTube Data API key, and a Gemini API key plus model id. Do not reuse `LLM_API_KEY`, `EMBEDDING_API_KEY`, or `GOOGLE_SHEETS_CREDENTIALS_JSON` for those products.

## 10. Exact manual resources required for Phase 0B

Phase 0B was not started. The owner needs to supply or open the following before infrastructure approval:

1. The git base for backend UGC work. Local backend `main` is ahead 4 and behind 59 from `origin/main`, and the current checkout is a dirty feature branch.
2. The production frontend and backend Vercel project names, production hostnames, and the git SHA deployed on each. Local files disagree (`gxp-frontend`, `gxp-backend`, `gxp-new-backend.vercel.app`, `guide-xpert-backend.vercel.app`).
3. Atlas screen or export, without connection strings pasted into chat: cluster name, tier, region, max connections, current connections, CPU, storage used, backup enabled or not, last successful snapshot, and the database name.
4. Vercel cron history for the nine scheduled paths: last success, duration, and failures. Also whether `/api/cron/process-support-email`, `/api/cron/support-email-retention`, `/api/cron/osvi-outbound-due`, and the two analytics cron routes are invoked outside `vercel.json`.
5. Confirmation that production already has `MONGODB_URI`, `ADMIN_JWT_SECRET`, and one of `GUIDEXPERT_CRON_SECRET` or `CRON_SECRET`. Report presence only.
6. An Apify account decision: where the token will live, and whether both approved actors are callable from that account. Do not run them yet.
7. A Google Cloud project for YouTube Data API v3, with quota owner identified.
8. The Gemini Flash model id the owner wants locked, and which Google project will bill it.
9. Whether privileged-phone super admins and existing super admins should automatically see UGC. The code will grant them access if UGC uses `requireAdminSection` unchanged.
10. A backup restore owner. Repository docs tell operators to back up before index builds. They do not prove a restore has been rehearsed.

## Acceptance

Both repositories were inspected. Architecture, auth, crons, the absent Apify integration, and connection management are documented against files. Safe local checks ran. External capacity and provider accounts are listed as not verified. Application code and production systems were not modified.
