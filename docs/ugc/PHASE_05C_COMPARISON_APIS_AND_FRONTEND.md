# Phase 5C — Comparison APIs and Frontend

Verdict: **PASS locally.** The comparisons workspace reads stored analytics through the Phase 5A engine. It does not call Gemini, Instagram, or YouTube. Phase 4B remains blocked. Phase 5B was not started.

Date: 2 December 2026. Additional expenditure is ₹0.

Local workspace: `http://127.0.0.1:5179/ugc/admin/comparisons`

## 1. Phase verdict

`/ugc/admin/comparisons` is a working comparison page. Two stored creators can be selected, the authenticated read-only API returns `ugc-comparison-1`, and the page renders that response. Follower-based and view-based engagement stay separate. There is no overall winner, no generated genre, and no AI insight.

## 2. Architecture

The admin route parses the query, loads active creator ids on the server, and passes that scope into `compareSubjects`. The engine still loads each subject through `readCreatorAnalytics` or `readAccountAnalytics`. The page does not recalculate likes, comments, views, or engagement.

A caller-supplied `allowedCreatorIds` value is an unknown query key and is rejected before the engine runs. The optional engine allow-list is therefore not an HTTP authorization bypass.

The local preview on `127.0.0.1:5099` uses the same parser and the same server-derived scope. It remains GET-only, requires the local preview header, and connects with `autoIndex: false`.

## 3. Files created and modified

Created:

- `services/ugc/comparison/request.js`
- `test/ugcComparisonApi.test.js`
- `GuideXpert-Frontend-ugc/src/pages/ugc/analytics/ComparisonPage.jsx`
- `GuideXpert-Frontend-ugc/src/pages/ugc/analytics/ComparisonPage.ui.test.jsx`
- `docs/ugc/PHASE_05C_COMPARISON_APIS_AND_FRONTEND.md`
- `docs/ugc/screenshots/phase-05c/`

Modified for this phase:

- `routes/ugcAnalyticsRoutes.js`
- `scripts/ugcAnalyticsPreview.js`
- `GuideXpert-Frontend-ugc/src/App.jsx`
- `GuideXpert-Frontend-ugc/src/pages/ugc/workspace/UgcWorkspaceLayout.jsx`
- `GuideXpert-Frontend-ugc/src/pages/ugc/workspace/UgcWorkspace.ui.test.jsx`
- `GuideXpert-Frontend-ugc/src/pages/ugc/workspace/ugcWorkspace.css`
- `GuideXpert-Frontend-ugc/src/pages/ugc/analytics/charts.jsx`
- `GuideXpert-Frontend-ugc/src/utils/adminApi.js`
- `docs/ugc/DEVELOPMENT_CHECKPOINT.md`

The existing Phase 4A, 4B, and 5A files, the uncommitted workspace redesign, and the uncommitted JEE and CRM edits were left in place. Nothing was committed or merged.

## 4. API endpoints

`GET /api/admin/ugc/analytics/comparisons`

Subjects use `creator:<id>` or `account:<id>`, comma-separated or repeated. Two to five subjects are required.

Accepted filters: `ownership`, `timezone`, `platform`, `format`, `publishedFrom`, `publishedTo`, `observedAt`.

Any other key, including `allowedCreatorIds` and `genre`, returns 400. An unsupported format, platform, timezone, or date range returns 400 from the analytics query validator. The route does not drop an unknown filter and continue.

## 5. Authentication and authorization

The route uses the existing analytics gate: `requireUgcEnabled`, `requireAdmin`, and `requireAdminSection('ugc')`.

- A missing token returns 401.
- An admin without the UGC section returns 403.
- `UGC_ENABLED=false` returns `ugc_disabled` for a Super Admin as well.
- Invalid ids return 400.
- A duplicate subject, including a creator together with one of its accounts, returns `duplicate_subject`.
- An archived creator or account returns 404.
- One subject, or six subjects, returns `subject_count`.
- A subject outside the server-derived active-creator scope returns 403 `unauthorized_subject`.

The response omits execution ids, credentials, and budget fields. The API tests confirmed provider-execution and budget collections are not written.

## 6. Frontend components

`ComparisonPage` is the comparisons route inside the UGC workspace. The navigation label is "Comparisons".

`getUgcComparison` calls the admin endpoint. `GroupedBars` draws one metric per chart with a zero baseline. Search and comparison requests are aborted when the query changes.

`.ugc-compare` supplies the page spacing. The existing `:where(.ugc-shell) section { padding: 0 }` rule was not removed. Panel padding still comes from `.ugc-panel`.

## 7. Creator selection

The directory search accepts a name or handle and a platform. Each result shows the platform, handle, audience, and observation time. Followers and subscribers stay separate. A creator and an account can be added independently. The same subject cannot be added twice. The sixth subject is disabled. Fewer than two subjects does not call the comparison API.

Selected subjects and applied filters are stored in the URL. Creator links keep that query, so returning to the comparison restores the selection.

## 8. Metric comparison presentation

The table keeps metric names in a sticky first column. Audience, collected content, likes, comments, views, engagement, and growth each have their own row. Unsupported platform metrics say "Unsupported". A missing history says "Insufficient data". Contributing counts are shown under the value.

`?fixture=layout` renders a separate five-column table. Its heading states that the columns are disposable fixture data and are not stored validation records.

## 9. Charts

Likes, comments, and views are three bar charts. Each chart has one unit and a Y axis that starts at 0. Chart labels use the platform and handle. Missing values are omitted rather than drawn as zero. Weekday charts describe the collected sample and are captioned as sample counts.

## 10. Comparability and data quality

The page prints the engine status and formula for average likes, mean follower engagement, mean view engagement, and aggregate view engagement. Cross-platform pairs are limited comparability. YouTube follower-based engagement is unsupported. Rankings appear only when the contract provides them. The overall ranking stays `unsupported`.

Shared content is described as not independent evidence. An owner-id difference is not described as a verified collaboration. Publishing distributions are labeled as an observed sample, not a recommended posting time.

Insights are labeled "Data-derived" and list their metric ids. Genre analytics says classification is unavailable and draws no genre chart. AI insights says analysis is unavailable and has no generate or retry control.

## 11. Actual validation results

The page values below came from `GET /api/admin/ugc/analytics/comparisons` for the two stored creators. They were not hardcoded in the page.

Instagram `@___venkat.__.32`:

- Followers 645. Following 397. Subscribers unsupported.
- Collected content 5. Owned 4. Collaborator-associated 1.
- Likes 854, average 170.8. Comments 24, average 4.8.
- Views 14,879 from 1 item.
- Mean follower-based engagement 27.2248%. Mean view-based engagement 2.9706% from 1 item.

YouTube `@adityamusic`:

- Subscribers 37,100,000. Lifetime channel views 41,486,344,812. Followers unsupported.
- Collected and owned content 5.
- Likes 980, average 196. Comments 5, average 1.
- Views 50,830, average 10,166.
- Mean view-based engagement 2.2307%. Aggregate view-based engagement 1.9378%.

Both accounts report insufficient audience growth. Each has one account snapshot. Genre availability is unavailable. AI insights are unavailable. The overall ranking is unsupported.

Applying ownership `owned` changes the Instagram collected count to 4 and the collaborator-associated count to 0. The URL keeps `ownership=owned` on the creator page and after returning.

## 12. Responsive design verification

Measured in the browser on 2 December 2026:

| Width | Page overflow | Comparison table |
| --- | --- | --- |
| 1440 | No. Document scroll width equals 1440. | Two columns fit. |
| 1280 | No. Document scroll width equals 1280. | Two columns fit inside the content area. |
| 768 | No. Document scroll width equals 768. | The real two-column table and the long-label fixture table scroll inside the panel. |
| 390 | No. Document scroll width equals 390. | The table scrolls inside a 324px panel. Metric labels remain in the sticky first column. Filters stack in one column. |

The workspace content area scrolls vertically. The shell itself does not grow a second page scrollbar.

## 13. Screenshots

Stored in `docs/ugc/screenshots/phase-05c/`:

1. `01-empty-selection.png` — no subjects selected.
2. `02-creator-selection.png` — searchable creator and account rows.
3. `03-two-subject-comparison.png` — stored Instagram and YouTube metrics.
4. `04-performance-charts.png` — separate likes, comments, and views charts.
5. `05-engagement-comparison.png` — comparability statuses and formulas.
6. `06-data-quality-and-insights.png` — warnings, data-derived insights, unavailable genre and AI sections.
7. `07-mobile-comparison.png` — 390px filters.
8. `08-mobile-comparison-table.png` — sticky metric labels with the subject column clipped for horizontal scroll.
9. `09-fixture-five-subjects.png` — labeled fixture table. Those numbers are not validation data.

## 14. Backend and frontend tests

Backend, one run: 35 passed.

- `test/ugcComparisonApi.test.js`
- `test/ugcComparison.test.js`
- `test/ugcAnalytics.test.js`
- `test/ugcAnalyticsApi.test.js`
- `test/ugcClassification.test.js`

Frontend UGC UI: 22 passed across 5 files, including comparison selection, limits, charts, filters, URL state, limited comparability, insights, unavailable AI and genre states, loading and error states, and the workspace shell.

## 15. Production build results

`npm run build` in `GuideXpert-Frontend-ugc` completed. Vite reported the existing large-chunk warning and the existing poster-library import notes. The comparison page was emitted as its own chunk.

## 16. Financial preservation

Read after the browser checks. No record was modified.

- Gemini lock `.ugc-validation/gemini-text-health-4b1.json` remains `stopped`.
- Gemini reservation $0.025821. Planning remainder $0.974179. `actualBilledUsd` null.
- Instagram reservation $0.50. Settled Instagram spend $0.003233.
- Validation database still has 2 creators, 2 account snapshots, and 10 content records.

No Gemini call, provider call, media transfer, billing change, `.env` edit, or feature-flag change was made.

## 17. Existing application impact

The comparisons placeholder was replaced. Overview, creators, Instagram, YouTube, content, genres, synchronization, reports, and settings routes were not redesigned. The workspace UI suite still passes.

JEE and CRM files remain uncommitted and were not edited for this phase. The primary frontend and backend checkouts were not used.

## 18. Outstanding blockers

Phase 4B is still blocked by the HTTP 503 from `gemini-3.6-flash`. The lock stays stopped. Genre classification remains unavailable because no classifications are stored. Phase 5B AI insights were not implemented.

## 19. Next phase recommendation

Do not retry Phase 4B.1, start Phase 4B.2, or start Phase 5B. AI insights should wait until a later, separately approved Gemini validation succeeds.
