    # Phase 3B — UGC Analytics APIs and Professional Admin Dashboard

    Status: **PASS, local.** The read-only analytics APIs and the admin dashboard both use the stored Instagram and YouTube observations. No provider request was made.

    Verification date: 30 November 2026.

    No Instagram, YouTube, Gemini, or other model request was sent. No media was downloaded. No Atlas database was opened. `.env` was not modified. Feature flags were not enabled in the application environment. No cron job, sync route, execution route, or production deployment was added. The validation database was read and left unchanged. Actual API expenditure is $0. Additional out-of-pocket expenditure is ₹0.

    ## 1. Phase verdict

    `GET /api/admin/ugc/analytics/*` exposes the Phase 3A engine to an authenticated administrator with the `ugc` section. The dashboard at `/ugc-admin` renders those responses. Provider-reported lifetime totals stay separate from the collected sample. Missing metrics stay unavailable. One stored observation is shown as insufficient history.

    ## 2. Architecture

    ```text
    Admin browser
      -> GET /api/admin/ugc/analytics/*
      -> requireUgcEnabled
      -> requireAdmin
      -> requireAdminSection('ugc')
      -> Phase 3A readers
      -> existing snapshot, content, and association collections
    ```

    The dashboard does not call a provider adapter, the sync scheduler, or the charge-revision service. A temporary preview process was used only to render the local validation data. It does not load `server.js` or `.env`, and it is not part of the production server.

    ## 3. Files created and modified

    Created:

    - `routes/ugcAnalyticsRoutes.js`
    - `services/ugc/analytics/directory.js`
    - `scripts/ugcAnalyticsPreview.js`
    - `test/ugcAnalyticsApi.test.js`
    - `GuideXpert-Frontend-ugc/src/pages/ugc/analytics/OverviewPage.jsx`
    - `GuideXpert-Frontend-ugc/src/pages/ugc/analytics/CreatorPage.jsx`
    - `GuideXpert-Frontend-ugc/src/pages/ugc/analytics/AccountPage.jsx`
    - `GuideXpert-Frontend-ugc/src/pages/ugc/analytics/ContentPage.jsx`
    - `GuideXpert-Frontend-ugc/src/pages/ugc/analytics/AccountReport.jsx`
    - `GuideXpert-Frontend-ugc/src/pages/ugc/analytics/ContentTable.jsx`
    - `GuideXpert-Frontend-ugc/src/pages/ugc/analytics/charts.jsx`
    - `GuideXpert-Frontend-ugc/src/pages/ugc/analytics/ui.jsx`
    - `GuideXpert-Frontend-ugc/src/pages/ugc/analytics/filters.js`
    - `GuideXpert-Frontend-ugc/src/pages/ugc/analytics/format.js`
    - `GuideXpert-Frontend-ugc/src/pages/ugc/analytics/UgcAnalytics.ui.test.jsx`
    - `docs/ugc/screenshots/`
    - `docs/ugc/PHASE_03B_ANALYTICS_APIS_AND_DASHBOARD.md`

    Modified:

    - `services/ugc/analytics/load.js`, `present.js`, and `index.js`
    - `routes/ugcAdminRoutes.js`
    - `test/ugcAnalytics.test.js`
    - `GuideXpert-Frontend-ugc/src/App.jsx`
    - `GuideXpert-Frontend-ugc/src/pages/ugc/UgcAdminPage.jsx`
    - `GuideXpert-Frontend-ugc/src/utils/adminApi.js`
    - `GuideXpert-Frontend-ugc/src/components/Admin/AdminLayout.jsx`
    - the existing UGC admin UI tests

    `requireAdminSection` was not changed. Super Admin still bypasses only the section list, not `UGC_ENABLED`.

    ## 4. Backend endpoints and contracts

    All routes are GET and use contract version 1.

    | Route | Response |
    | --- | --- |
    | `/api/admin/ugc/analytics/overview` | Active creators, Instagram accounts, YouTube accounts, verified accounts, distinct collected content, latest observation, and coverage. Followers and subscribers are not added together. |
    | `/api/admin/ugc/analytics/creators` | Searchable directory. Each account row keeps its own audience and labels the mean item engagement. |
    | `/api/admin/ugc/analytics/creators/:creatorId` | Existing creator contract. |
    | `/api/admin/ugc/analytics/accounts/:accountId` | Existing account contract, including growth, posting, formats, and data quality. |
    | `/api/admin/ugc/analytics/accounts/:accountId/content` | Paged content list. Sample totals are not recalculated from the page. |
    | `/api/admin/ugc/analytics/content/:contentId` | One canonical item, ownership evidence, latest metrics, and stored history. |

    Growth, posting, and format sections are fields on the account contract. They do not have separate routes.

    Page size is at most 25. The sample cap remains 500. A publication range longer than ten years is rejected. Unknown query keys are rejected. Invalid ids return 400. Archived creators, archived accounts, and unknown content return 404.

    ## 5. Authentication and authorization

    The analytics router runs `requireUgcEnabled`, then `requireAdmin`, then `requireAdminSection('ugc')`.

    A missing token returns 401. An administrator without the `ugc` section returns 403. A Super Admin with `UGC_ENABLED` not equal to `true` returns `403 ugc_disabled`. The status route still reports `enabled: false` when the flag is off, including for a Super Admin.

    Guessed creator, account, and content ids do not return another record. Content linked only to an archived creator returns 404.

    ## 6. Frontend routes and pages

    The existing `/ugc-admin` shell remains. When the module is enabled it renders:

    - `/ugc-admin` — overview and creator directory
    - `/ugc-admin/manage` — existing creator records
    - `/ugc-admin/creators/:creatorId` — creator analytics with an account selector
    - `/ugc-admin/accounts/:accountId` — platform account analytics
    - `/ugc-admin/content/:contentId` — content detail

    The admin sidebar has one new `UGC Analytics` item for the `ugc` section. Filters are stored in the URL: platform, ownership, format, publication dates, observation cutoff, sort, page, account, timezone, and section. The account summary request does not send the content-table page, so paging the table does not reload the KPIs from a smaller slice.

    ## 7. UI components

    The pages use the existing slate admin styling. Shared pieces are KPI cards, a metric value that keeps missing, hidden, and unsupported states visible, quality notes, the filter bar, and the content table. Captions can be expanded. A public link is rendered only when the permalink availability is `present` and the value is an `https` URL. There is no thumbnail and no media download.

    The creator page has Overview, Content Performance, Audience Growth, Posting Activity, and Content Formats. It does not show audience age, gender, location, interests, genre, a quality score, or a recommendation.

    ## 8. Chart implementations

    Charts use the existing Recharts dependency. A series with one stored observation shows that observation and the text “Historical growth unavailable: only one observation.” Empty series say that no observation is stored. Lines connect stored points only. Missing days are not filled in. Weekday, hour, and format charts are labeled as collected-sample counts. The top-content chart is ranked from the analyzed sample, not from the current table page.

    ## 9. Analytics correctness verification

    Confirmed and covered by regression tests:

    - Page 2 of a three-item sample keeps the same like total, follower count, and engagement as page 1.
    - Ranking happens before the page slice. The highest-like item stays on page 1.
    - A content snapshot after the cutoff is excluded from the current total and from the history series.
    - A post published after the cutoff is excluded from that historical sample.
    - Account observation time and content observation time are reported separately. The validation responses say they are not aligned.
    - Missing likes, comments, and views are excluded. A real zero stays in the total.
    - Owned and collaborator scopes filter the sample. A shared canonical content id is counted once in the creator total.
    - Archived accounts and archived creators cannot be queried.
    - History is limited to 50 observations per content item, so one item cannot consume the whole history read.

    The directory mean follower rate for the Instagram sample is 27.22%. The cumulative ratio is shown separately as 136.12% from 878 / 645. The YouTube cumulative view rate is 1.94% from 985 / 50,830. The mean of the item view rates is 2.23%.

    ## 10. Filtering and pagination

    The API accepts platform, ownership, format, publication bounds, observation cutoff, sort, timezone, page, and page size. The directory also accepts a bounded text search. Changing a filter resets the page. Content paging is a separate request from the account summary. The validation content list returns the reel first when sorted by likes, and the sample like total stays 854 on every page.

    ## 11. Data quality presentation

    The pages state when the sample is not the provider-reported history, how many items have views, when growth has only one observation, when the sample is truncated, when Shorts classification is unavailable, and that an owner-id difference is not proof of an official collaboration. A missing metric is labeled Unavailable, Hidden, or Unsupported. It is not shown as zero.

    ## 12. Actual local analytics results

    Read through the preview API from `mongodb://127.0.0.1:27018/ugc_validation`.

    Instagram account `6b0d9c7f6485dc04190f76c8`:

    | Metric | Result |
    | --- | --- |
    | Followers | 645 |
    | Following | 397 |
    | Provider-reported posts | 10 |
    | Collected posts | 5 |
    | Owned | 4 |
    | Collaborator-associated | 1 |
    | Observed likes | 854, average 170.8 |
    | Observed comments | 24, average 4.8 |
    | Mean follower-based engagement | 27.22% |
    | Cumulative follower ratio | 136.12% (878 / 645) |
    | Observed views | 14,879 from 1 item |
    | Follower growth | insufficient, one observation |

    YouTube account `6b0d9c7f6485dc04190f76cd`, Aditya Music:

    | Metric | Result |
    | --- | --- |
    | Subscribers | 37,100,000 |
    | Lifetime channel views | 41,486,344,812 |
    | Provider-reported videos | 34,005 |
    | Collected videos | 5 |
    | Observed likes | 980 |
    | Observed comments | 5 |
    | Observed views | 50,830, average 10,166 |
    | Cumulative view-based engagement | 1.94% (985 / 50,830) |
    | Mean item view rate | 2.23% |
    | Subscriber growth | insufficient, one observation |
    | Shorts | unsupported |

    The dashboard received these values from the API. They are not hardcoded in the pages.

    ## 13. Screenshots of completed pages

    Captured from the local preview at desktop width and at a 390 by 844 viewport. No credentials are shown.

    - [Overview, desktop](screenshots/overview-desktop.png)
    - [Instagram account metrics, desktop](screenshots/instagram-account-desktop.png)
    - [YouTube account metrics, desktop](screenshots/youtube-account-desktop.png)
    - [Overview, mobile](screenshots/overview-mobile.png)
    - [Content detail, mobile](screenshots/content-mobile.png)

    ## 14. Backend and frontend test results

    Backend suites were run as separate `node --test` processes. `npm test` was not run.

    | Suite | Result |
    | --- | --- |
    | `test/ugcAnalytics.test.js` | 7 passed |
    | `test/ugcAnalyticsApi.test.js` | 4 passed |
    | `test/ugcAdminFoundation.test.js` | 6 passed |
    | `test/ugcProviders.test.js` | 9 passed |
    | `test/ugcDurableExecution.test.js` | 23 passed |
    | `test/ugcLiveValidation.test.js` | 4 passed |
    | `test/ugcIdentityReconcile.test.js` | 4 passed |
    | `test/ugcCreatorManagement.test.js` | 9 passed |
    | `test/ugcProfileUrl.test.js` | 3 passed |
    | `test/ugcContentPersistence.test.js` | 11 passed |
    | `test/ugcIngestion.test.js` | 11 passed |
    | `test/ugcSynchronization.test.js` | 13 passed |
    | `test/ugcChargeRevision.test.js` | 3 passed |

    Frontend Vitest:

    | Suite | Result |
    | --- | --- |
    | `UgcAdminPage.ui.test.jsx` | 5 passed |
    | `UgcCreatorsPage.ui.test.jsx` | 6 passed |
    | `UgcAnalytics.ui.test.jsx` | 4 passed |

    The UI tests cover the directory, creator navigation, filters, KPI labels, the content table, pagination, missing metrics, insufficient history, empty and error states, and a horizontally scrollable table.

    ## 15. Frontend build results

    `npm run build` in `GuideXpert-Frontend-ugc` completed successfully. Vite reported the existing large-chunk warning. The production build was not given `VITE_UGC_PREVIEW`, so the preview header is not enabled in that bundle.

    ## 16. Existing application impact

    Creator management remains at `/ugc-admin/manage`. The module still shows the disabled state when `UGC_ENABLED` is not `true`, and it does not load analytics in that state. No other admin route was changed except the new sidebar link. Live execution and live synchronization stay disabled.

    ## 17. Security verification

    The API tests confirm 401 without a token, 403 without the section, and 403 for a Super Admin while the flag is off. Responses checked in the tests do not contain `sourceExecutionId`, `actualUsd`, or creator notes. The analytics routes do not accept POST. The preview process accepts only a loopback caller with the local preview header, and it is not mounted by `server.js`.

    After the read, the validation ledger was still reserved $0.50, settled $0.003233, both original `actualUsd` values null, and the retry authorization closed.

    ## 18. Actual API expenditure

    **$0.** No external API was called. Additional out-of-pocket expenditure is ₹0.

    ## 19. Outstanding limitations

    - The Instagram sample is 5 of 10 provider-reported posts. The YouTube sample is 5 of 34,005 provider-reported videos.
    - Follower and subscriber growth remain unavailable because each account has one snapshot.
    - Instagram views exist for one reel. The four carousels do not have views.
    - Account and content observations differ by about 15 seconds, so the denominators are not exactly aligned.
    - Shorts classification, saves, shares, and reposts remain unsupported. Plays on the stored sample are unsupported.
    - A collaborator row is an owner-id difference, not a verified collaboration.
    - The unresolved $0.50 reservation remains. Phase 0E remains blocked. Genre classification was not started.
    - The local preview script is a read-only development process. It is not a production authentication bypass.

    ## 20. Recommended next phase

    Stop here. Do not add genre classification, enable live synchronization, repair the existing ledger, or deploy this dashboard without a separate owner approval.
