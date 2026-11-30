# Phase 1A — UGC module foundation

Status: **CONDITIONAL PASS**. The isolated foundation is in place. It is not production-ready, and it does not authorize live activation.

Verification date: 30 November 2026.

No Apify, YouTube, or Gemini request was sent. No production database was opened. No administrator record was created or edited. UGC activation flags in the gitignored `.env` remain `false`. `UGC_GEMINI_MODEL` remains `gemini-3.6-flash`. Phase 0E is not passed. Phase 1B was not started.

## 1. Executive summary

The UGC worktrees now have a separate admin module. `GET /api/admin/ugc/status` sits behind the existing admin JWT check and the `ugc` section gate. The frontend route `/ugc-admin` is outside the current admin sidebar. It shows a disabled, unauthorized, error, or empty overview state and does not invent creator or AI figures.

Super admins pass `requireAdminSection` for every registered section, including `ugc`. That is existing platform behavior. The module still stays unavailable while `UGC_ENABLED` is not exactly `true`. Turning the flag on needs a separate owner approval because of that bypass.

## 2. Architecture implemented

| Piece | Choice |
| --- | --- |
| Backend workspace | `/Users/venkatesh/Guidexpert/GuideXpert-Backend-ugc` on `feat/ugc-intelligence-platform` (`0ac99d3` plus these files) |
| Frontend workspace | `/Users/venkatesh/Guidexpert/GuideXpert-Frontend-ugc` on `feat/ugc-intelligence-platform` (`aa2fa72` plus these files) |
| API | `GET /api/admin/ugc/status` |
| Page | `/ugc-admin` |
| Section key | `ugc` |
| Flags | On only when the environment value is exactly `true` |
| Providers | Named in the status payload with `checked: false` |
| Persistence | None |

The status payload contains the module name, `enabled`, `mode: metadata-only`, the primary Instagram Actor name, the YouTube Data API name, and whether classification, live sync, and fallback are available. Child features stay unavailable unless `UGC_ENABLED` is also exactly `true`. The handler does not call a provider, open MongoDB, or return health or creator counts.

## 3. Backend files

Created:

- `services/ugc/flags.js`
- `routes/ugcAdminRoutes.js`
- `test/ugcAdminFoundation.test.js`

Modified:

- `server.js` — mount `/api/admin/ugc` before the generic `/api/admin` router
- `constants/adminSectionKeys.js` — allow `ugc` to be stored on an admin later
- `.env.example` — non-secret defaults, all `false`

Existing untracked `docs/ugc/` and `feasibility/` files were kept. The original GuideXpert checkouts were not modified.

## 4. Frontend files

Created:

- `src/pages/ugc/UgcAdminPage.jsx`
- `src/pages/ugc/UgcAdminPage.ui.test.jsx`
- `src/utils/ugcAccess.js`

Modified:

- `src/App.jsx` — route `/ugc-admin`
- `src/constants/adminSectionAccess.js` — `ugc` option and admin group
- `src/utils/adminApi.js` — `getUgcStatus`

The existing admin sidebar was not changed. There is no global navigation link yet. The route is the entry point.

## 5. Routes

| Method and path | Gate |
| --- | --- |
| `GET /api/admin/ugc/status` | `requireAdmin`, then `requireAdminSection('ugc')` |
| `/ugc-admin` | Client session, then `canAccessUgc`. The API remains the security boundary |

Unauthenticated API calls return 401. An authenticated admin without `ugc`, and without `isSuperAdmin`, returns 403 `section_forbidden`. An authorized caller receives 200 even when the module is disabled, so the shell can show that state.

## 6. Authorization behavior

- Missing `Authorization` header: 401.
- Invalid bearer token: 401.
- Admin whose `sectionAccess` does not include `ugc`: 403.
- Admin with `sectionAccess` containing `ugc`: 200.
- `isSuperAdmin: true` with an empty `sectionAccess`: 200, because `requireAdminSection` already bypasses section keys. The disabled flag still makes `enabled` false.
- The client cannot send a role that the server trusts. `requireAdmin` loads the admin from the token's `adminId`.
- No production admin was granted `ugc`.
- Privileged-phone login still creates a super admin. That code was not changed. Those accounts inherit the existing super-admin section bypass.

Live activation is not approved. Before `UGC_ENABLED` is set to `true` in any shared environment, the owner needs to accept that every super admin, including privileged-phone super admins, can call the UGC API.

## 7. Feature flag behavior

A flag is on only for the exact string `true`. Missing values, `false`, `1`, and `TRUE` stay off.

| Condition | `enabled` | Classification | Live sync |
| --- | --- | --- | --- |
| Flag missing | false | false | false |
| `UGC_ENABLED=TRUE` or `1` | false | false | false |
| `UGC_ENABLED=false` while child flags are `true` | false | false | false |
| `UGC_ENABLED=true` and child flags `false` | true | false | false |

The browser does not read these flags. It displays the server payload. The gitignored `.env` was not switched on. `.env.example` documents the defaults.

## 8. Test results

| Suite | Result |
| --- | --- |
| `node --test test/ugcAdminFoundation.test.js` | 6 passed, 0 failed. Uses a stubbed `Admin.findById` and does not connect to MongoDB |
| `src/pages/ugc/UgcAdminPage.ui.test.jsx` | 5 passed, 0 failed |
| Feasibility tests (Instagram 9, YouTube 10, Gemini 10) | 29 passed, 0 failed |
| `npm run build` in the frontend worktree | Passed |

The backend WhatsApp suite and any test that calls Apify, YouTube, Gemini, or Atlas were not run.

A local preview of the built frontend opened `/ugc-admin` in a browser that already had an admin session without the `ugc` section. The page showed “You do not have access to UGC Analytics.” and did not request the status endpoint. The unauthenticated redirect to `/admin/login` is covered by the UI test.

## 9. Existing application compatibility

The new route is outside `AdminLayout`. Existing admin, student, CRM, counselling, predictor, chatbot, WhatsApp, support email, JEE mock, and Answer Studio routes were not rewritten. No cron was added. Existing section checks were not loosened. Adding `ugc` to the section allowlist makes it selectable later in Manage Admins. It does not grant it to current administrators.

`node --check server.js` passed. The production server was not started, so live compatibility of unrelated routes was not exercised against Atlas.

## 10. Security limitations

- Frontend route protection is not the boundary. A caller can hit the API directly.
- Super admins bypass the new section key. The fail-closed flag is what keeps the module unavailable today.
- `requireAdmin` still reads the admin document from MongoDB on each request. The UGC handler does not query MongoDB itself. Tests stub `findById` and never connect.
- The status response names providers. It does not report that they are healthy.
- No rate limit was added to this one read endpoint.

## 11. Outstanding blockers

1. Owner approval before any environment sets `UGC_ENABLED=true`, because super admins will pass the section gate.
2. An explicit `ugc` grant for the administrators who should use the module, done outside this phase and not by editing production records from here.
3. Phase 0E remains blocked. Classification, live sync, fallback, and media processing stay off.
4. No creator persistence, collection, or dashboard metrics exist yet.
5. The main admin sidebar does not link to `/ugc-admin`.
6. Vercel, Atlas capacity, and YouTube quota remain unverified from Phase 0.

## 12. Verdict

**CONDITIONAL PASS**

The foundation meets the Phase 1A acceptance checks inside the isolated worktrees. The condition is the existing super-admin section bypass: do not enable the module until the owner accepts that implication. This is not a production deployment and not a pass for Phase 0E.

Phase 1B should not start until the owner asks for the next metadata slice.
