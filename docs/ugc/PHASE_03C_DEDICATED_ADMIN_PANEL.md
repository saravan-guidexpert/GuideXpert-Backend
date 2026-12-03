# Phase 3C — Dedicated UGC Analytics Admin Panel

Status: **PASS, local.** `/ugc/admin` opens a separate UGC workspace. It uses the stored Instagram and YouTube observations through the existing read-only analytics APIs. No provider request was made.

Verification date: 30 November 2026.

No Instagram, YouTube, Gemini, or other model request was sent. No media was downloaded. No Atlas database was opened. `.env` was not modified. Feature flags were not enabled in the application environment. No cron job, sync route, execution route, or production deployment was added. The validation database was read and left unchanged. Actual API expenditure is $0. Additional out-of-pocket expenditure is ₹0.

## 1. Phase verdict

The dedicated workspace has its own login, sidebar, header, and pages. It does not render inside the GuideXpert admin shell. Creator management, Instagram analytics, YouTube analytics, the content library, and content detail all read stored data. Genre analytics, AI comparisons, synchronization, reports, and settings are present and labeled as unavailable where the capability does not exist.

## 2. Architecture

```text
Browser /ugc/admin
  -> UgcWorkspaceLayout
  -> require session, ugc section, UGC_ENABLED
  -> existing creator and analytics APIs
  -> GET /api/admin/ugc/analytics/content for the cross-account library
```

`/ugc-admin/*` redirects to the matching `/ugc/admin` path and keeps the query string. The GuideXpert sidebar link now points at `/ugc/admin`, which leaves the old admin layout.

## 3. Files created and modified

Created:

- `routes` addition on the existing analytics router for the content library
- `services/ugc/analytics/index.js` `readContentLibrary`
- `GuideXpert-Frontend-ugc/src/pages/ugc/workspace/UgcWorkspaceLayout.jsx`
- `GuideXpert-Frontend-ugc/src/pages/ugc/workspace/UgcLoginPage.jsx`
- `GuideXpert-Frontend-ugc/src/pages/ugc/workspace/UgcLegacyRedirect.jsx`
- `GuideXpert-Frontend-ugc/src/pages/ugc/workspace/PlatformPage.jsx`
- `GuideXpert-Frontend-ugc/src/pages/ugc/workspace/ContentLibraryPage.jsx`
- `GuideXpert-Frontend-ugc/src/pages/ugc/workspace/PendingPages.jsx`
- `GuideXpert-Frontend-ugc/src/pages/ugc/workspace/paths.js`
- `GuideXpert-Frontend-ugc/src/pages/ugc/workspace/UgcWorkspace.ui.test.jsx`
- `docs/ugc/screenshots/phase-03c/`
- `docs/ugc/PHASE_03C_DEDICATED_ADMIN_PANEL.md`

Modified:

- `routes/ugcAnalyticsRoutes.js`
- `scripts/ugcAnalyticsPreview.js`
- `test/ugcAnalyticsApi.test.js`
- `GuideXpert-Frontend-ugc/src/App.jsx`
- `GuideXpert-Frontend-ugc/src/components/Admin/AdminLayout.jsx`
- `GuideXpert-Frontend-ugc/src/utils/adminApi.js`
- the existing UGC analytics and creator pages, so their links point at `/ugc/admin`
- the existing UGC UI tests

`requireAdminSection` was not changed. Super Admin still bypasses only the section list, not `UGC_ENABLED`.

## 4. Complete frontend route map

| Route | Page |
| --- | --- |
| `/ugc/admin/login` | Dedicated sign-in |
| `/ugc/admin` | Overview |
| `/ugc/admin/creators` | Creator management |
| `/ugc/admin/creators/:creatorId` | Creator analytics |
| `/ugc/admin/instagram` | Instagram workspace |
| `/ugc/admin/youtube` | YouTube workspace |
| `/ugc/admin/accounts/:accountId` | Account analytics |
| `/ugc/admin/content` | Content library |
| `/ugc/admin/content/:contentId` | Content analytics |
| `/ugc/admin/genres` | Genre analytics, unavailable |
| `/ugc/admin/comparisons` | AI comparisons, unavailable |
| `/ugc/admin/sync` | Synchronization status |
| `/ugc/admin/reports` | Read-only summary |
| `/ugc/admin/settings` | Server status |

Unknown nested paths render a not-found state inside the workspace. The route tree is lazy-loaded. An error boundary wraps the page outlet.

Legacy redirects:

- `/ugc-admin` to `/ugc/admin`
- `/ugc-admin/manage` to `/ugc/admin/creators`
- creator, account, and content paths keep their ids and query strings

## 5. Authentication architecture

The login page calls the existing `login` and `loginWithPhone` functions. It does not create a password store and it does not show the main admin development credential hint. After sign-in, `next` is accepted only when it starts with `/ugc/admin` and is not the login path.

An expired admin session on a UGC route returns to `/ugc/admin/login`. Every other admin route still returns to `/admin/login`. Logout uses the existing session clear and leaves the workspace.

The production bundle is built without `VITE_UGC_PREVIEW`, so it does not send the local preview header.

## 6. Authorization verification

The layout checks the stored session, then `canAccessUgc`, then `GET /api/admin/ugc/status`. Analytics stay unmounted until `enabled === true`. A Super Admin still sees the disabled state when the flag is off, because the analytics routes run `requireUgcEnabled` before the section gate. An administrator without the `ugc` section sees a denial page and no UGC payload. The API tests still cover 401, section 403, and Super Admin `403 ugc_disabled`.

## 7. Dedicated layout implementation

The shell is `UgcWorkspaceLayout`. The sidebar groups are Workspace, Platforms, Content Intelligence, and Operations. Icons come from `react-icons/lu`. The desktop sidebar collapses, and that choice is stored locally. A mobile drawer opens from the header. The header shows the page title, breadcrumb, latest observation when a page has reported one, the account menu, and logout. Search appears in the header only on overview, platform, and content-library pages.

The accent is the existing navy `#1e3a5f`.

## 8. Functional pages

Overview shows active creators, tracked platform accounts, Instagram accounts, YouTube channels, verified accounts, distinct collected content, the latest observation, the creator directory, recent content, and top sampled content. Followers and subscribers are not added together.

Creator management keeps create, edit, link, archive, and restore. Linking an account still saves a profile URL only. A linked account without an observation is labeled “Registered. No collected analytics.”

Creator analytics reuses the account report. The sections are Overview, Content Performance, Audience Growth, Engagement, Posting Activity, and Content Formats. Engagement cards come from the existing mean and cumulative fields.

Instagram and YouTube pages filter the directory by platform and render the selected account through the same report. Reel and carousel counts come from the format summary. Shorts stay unsupported. Duration is shown as a stored statistic and is not used to classify Shorts.

The content library and content detail read stored rows. A public link is rendered only when permalink availability is `present`.

## 9. Pending-feature pages

Genre analytics says classification is not enabled and reserves empty layout slots. It does not assign genres.

AI comparisons says no model is called and does not generate recommendations.

Synchronization says live sync is disabled. There is no Sync, Refresh, Retry, or Run action.

Reports shows the current overview counts and says downloads are not available.

Settings shows enabled, mode, classification, and live sync from the status payload. There are no toggles.

## 10. Reused frontend components

The workspace reuses `AccountReport`, the Recharts wrappers, `ContentTable`, `FilterBar`, KPI and quality notes, and the metric formatter. The frontend does not calculate a second engagement formula. Item engagement in the library is the existing `engagementReport` result for that item and its account denominator.

## 11. Backend API changes

`GET /api/admin/ugc/analytics/content` was added on the existing gated router. It loads active accounts of active creators, caps the association scan at 500, and keeps one row per canonical content id. An owned association wins over collaborator, then appeared. Filters cover platform, creator, account, ownership, format, publication range, sort, and a bounded title or caption search. The response includes creator name, handle, and the existing engagement object. It does not include execution ids, provider payloads, or financial fields.

The isolated preview now serves that GET, plus read-only creator list and creator detail, so the management directory can render stored creators. The preview remains GET-only, loopback-only, and header-gated. It does not load `.env` or `server.js`.

## 12. Responsive design verification

Rendered pages were checked in the browser.

| Width | Result |
| --- | --- |
| 1440 | Overview document width matched the viewport. Followers 645 and subscribers 37,100,000 were both present. |
| 1280 | No page-level horizontal overflow on the overview. |
| 768 | No page-level horizontal overflow. The sidebar is visible at this breakpoint. |
| 390 | No page-level horizontal overflow. The navigation drawer opens and lists every workspace group. |

Tables scroll inside their own containers. Long captions use overflow wrapping. Instagram, YouTube, the content library, and the content detail page also measured no page-level overflow at the desktop capture width.

## 13. Screenshots

Captured from the local preview. No credentials are shown.

- [Login](screenshots/phase-03c/login.png)
- [Overview](screenshots/phase-03c/overview-desktop.png)
- [Creator management](screenshots/phase-03c/creators-desktop.png)
- [Creator analytics](screenshots/phase-03c/creator-desktop.png)
- [Instagram](screenshots/phase-03c/instagram-desktop.png)
- [YouTube](screenshots/phase-03c/youtube-desktop.png)
- [Content library](screenshots/phase-03c/content-library.png)
- [Content detail](screenshots/phase-03c/content-detail.png)
- [Genre analytics](screenshots/phase-03c/genres.png)
- [AI comparisons](screenshots/phase-03c/comparisons.png)
- [Mobile overview](screenshots/phase-03c/overview-mobile.png)
- [Mobile navigation](screenshots/phase-03c/navigation-mobile.png)

## 14. Performance findings

The UGC login, layout, and pages are separate chunks. The production build still emits the existing application chunk above 500 kB. That chunk is the rest of GuideXpert, and this phase does not split it. Search on the overview, platform, and library pages waits 300 ms before updating the URL. Page changes ignore a response after the request is aborted. Account KPI requests do not include the content-table page.

## 15. Test results

Backend suites were run as separate `node --test` processes. `npm test` was not run.

| Suite | Result |
| --- | --- |
| `test/ugcAnalyticsApi.test.js` | 5 passed, including library dedupe |
| `test/ugcAnalytics.test.js` | 7 passed |
| `test/ugcAdminFoundation.test.js` | 6 passed |

Frontend Vitest for the UGC admin, creator management, analytics, and workspace files: 20 passed. Coverage includes the dedicated login redirect, section denial, disabled flag, sidebar and mobile drawer, legacy redirect, Instagram and YouTube pages, content library, and the unavailable genre, comparison, and sync states.

## 16. Production build results

`npm run build` in `GuideXpert-Frontend-ugc` completed successfully with Vite 7.3.1. The existing large-chunk, jsPDF, and html2canvas warnings remain. The build was not given `VITE_UGC_PREVIEW`.

## 17. Local startup and access instructions

The isolated API must select Atlas database `ugc_validation` through `MONGODB_URI`. Do not point the preview at the production `test` database.

From `GuideXpert-Backend-ugc`:

```bash
node scripts/ugcAnalyticsPreview.js
```

From `GuideXpert-Frontend-ugc`:

```bash
VITE_DIRECT_LOCAL_API=true VITE_API_URL=http://127.0.0.1:5099/api VITE_UGC_PREVIEW=1 npx vite --host 127.0.0.1 --port 5179
```

Open `http://127.0.0.1:5179/ugc/admin/login`.

That preview process sets `UGC_ENABLED=true` only for itself and accepts a loopback caller with the local preview header. It is not a production login. A normal deployment still requires an existing admin session, the `ugc` section, and `UGC_ENABLED=true` on the server. Stop the preview when you finish. Do not leave it running.

## 18. Existing application impact

GuideXpert admin routes still use `AdminLayout`. The only admin-shell change is the UGC sidebar target, which now leaves that shell for `/ugc/admin`. Creator mutations were not run against the validation database. Live execution and live synchronization stay disabled.

## 19. API expenditure

**$0.** No external API was called. Additional out-of-pocket expenditure is ₹0.

After the read, the validation ledger was still reserved $0.50, settled $0.003233, both failed executions had `actualUsd` null, and the retry authorization was closed with remaining profile and content operations at 0. Counts were 2 creators, 2 accounts, 2 account snapshots, 10 content rows, 10 associations, and 10 content snapshots.

## 20. Outstanding blockers

- The Instagram sample is 5 of 10 provider-reported posts. The YouTube sample is 5 of 34,005 provider-reported videos.
- Follower and subscriber growth remain unavailable because each account has one snapshot.
- Instagram views exist for one reel.
- Shorts classification is unsupported. Duration is not used as a substitute.
- Genre classification and AI comparison are not implemented.
- The unresolved $0.50 reservation remains. Phase 0E remains blocked.
- The local preview is a development process. It is not a production authentication bypass.

Stop here. Do not start Phase 4A, enable live synchronization, or deploy this workspace without a separate owner approval.
