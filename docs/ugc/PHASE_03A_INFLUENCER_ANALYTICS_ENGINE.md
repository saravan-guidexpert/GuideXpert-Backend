# Phase 3A — Deterministic Influencer Analytics and Performance Intelligence Engine

Status: **PASS, offline.** Account and content analytics are calculated from the stored snapshots. The Instagram and YouTube validation samples match the stored observations. No model call and no provider request was made.

Verification date: 30 November 2026.

No Instagram, YouTube, Gemini, or other LLM request was sent. No media was downloaded. No Atlas database was opened. No `.env` change, feature-flag change, cron registration, admin route, frontend change, or production deployment was made. The persistent validation database was read and left unchanged. Actual API expenditure is $0. Additional out-of-pocket expenditure is ₹0.

## 1. Phase verdict

`readAccountAnalytics` and `readCreatorAnalytics` are read-only. They use the existing creator, account, content, association, and snapshot collections. They do not create an analytics source collection and they do not mount an HTTP route.

Current performance uses the latest eligible observation for each content id. Older snapshots stay in the growth series and are not added to the current totals. Provider-reported lifetime totals stay separate from totals calculated on the collected sample. Five stored posts are not described as a complete account history when the provider reported more.

Follower growth and subscriber growth are `insufficient_data` because each validation account has one account snapshot.

## 2. Architecture

```text
query
  -> validate page, date range, ownership, format, and timezone
  -> reject an archived account or creator
  -> load a bounded association page on accountId + publishedAt
  -> load those content rows in one query
  -> aggregate the latest content snapshot at or before the cutoff
  -> load account snapshots on accountId + observedAt
  -> calculate performance, engagement, growth, posting, formats, and coverage
```

A creator report calculates each account separately, then counts canonical content once. Engagement denominators stay on the account that collected the content. They are not mixed across accounts.

The service does not import the execution engine, the sync scheduler, or a provider adapter.

## 3. Files created and modified

Created:

- `services/ugc/analytics/metrics.js`
- `services/ugc/analytics/time.js`
- `services/ugc/analytics/load.js`
- `services/ugc/analytics/present.js`
- `services/ugc/analytics/index.js`
- `test/ugcAnalytics.test.js`
- `docs/ugc/PHASE_03A_INFLUENCER_ANALYTICS_ENGINE.md`

Modified:

- `services/ugc/execution/budget.js` closes `reviseSettledCharge` unless the caller passes `allowLegacy: true`
- `test/ugcDurableExecution.test.js`, `test/ugcContentPersistence.test.js`, and `test/ugcChargeRevision.test.js` opt into that legacy path where they still document its old contract

No route, `vercel.json`, `.env`, or index definition was changed.

## 4. Analytics service contracts

Contract version is `1`. Both readers return `ok` and `contractVersion`.

`readAccountAnalytics` returns:

- `accountOverview`
- `performance`
- `engagement`
- `growth`
- `posting`
- `formats`
- `dataQuality`

`readCreatorAnalytics` returns `creatorOverview`. That overview lists one account report per active account and a deduplicated collected count. There is no creator-level engagement rate, because a follower or subscriber denominator belongs to one account.

An archived account returns `account_unavailable`. An archived creator returns `creator_archived`. Invalid page size, sort, ownership, format, timezone, or date range returns `invalid_query`.

Responses include availability objects and observation timestamps. They do not include provider payloads, credentials, or execution ids.

## 5. Metric definitions and formulas

A metric is usable only when its availability is `present` or `zero` and its value is a finite number. `missing`, `hidden`, and `unsupported` are excluded. A real zero stays zero. A missing value is not converted to zero.

For a set of usable values the summary reports:

- `sum`
- `average` = sum / contributing count
- `median`
- `min` and `max`
- `contributingCount`
- availability coverage across the whole sample, including items that did not contribute

Current content metrics use one snapshot per content id: the latest snapshot with `observedAt` at or before the cutoff. Historical snapshots of the same post are not summed.

Provider-reported followers, following, subscribers, lifetime content count, and lifetime channel views come from the latest account snapshot. Their source is `provider_reported_lifetime`. Collected counts use source `collected_sample`.

Duration statistics use only durations with availability `present`. A missing duration is excluded.

## 6. Engagement calculations

Instagram follower-based engagement, where likes, comments, and followers are usable:

`(likes + comments) / followers × 100`

View-based engagement, where likes, comments, and views are usable and views are greater than zero:

`(likes + comments) / views × 100`

YouTube uses the view-based rate. Subscriber-based interaction is a separate rate:

`(likes + comments) / subscribers × 100`

Follower-based engagement is `unsupported` for YouTube. Subscriber-based engagement is `unsupported` for Instagram. The two denominators are not combined.

`aggregate_ratio` divides one summed numerator by one denominator. `mean_of_individual_rates` averages each item's rate, so every item has equal weight. Those two numbers are both returned because they are not the same calculation. With one shared follower count, the mean of the item rates is the aggregate rate divided by the number of contributing items.

A zero follower, subscriber, or view count returns `zero_denominator` and no rate. A hidden subscriber count stays `hidden`. The response records whether the account snapshot time matches the content observation time. On the validation data they differ by about 15 seconds, so `denominatorAlignment.aligned` is false.

No industry benchmark or performance grade is assigned.

## 7. Growth calculations

Growth requires two usable observations of the same metric. The series contains only stored observations, ordered by `observedAt`. Missing days are not filled in.

Absolute change is the latest usable value minus the earliest usable value. A decrease stays negative. Percentage change is the absolute change divided by the absolute value of the earliest value, multiplied by 100. If the earliest value is zero, the percentage is null and `percentageStatus` is `zero_base`.

Publication time is not used as an observation time. Content growth uses content snapshot times. Account growth uses account snapshot times.

With one stored account snapshot, follower, subscriber, content-count, and channel-view growth are `insufficient_data`.

## 8. Posting activity analytics

Publication timestamps are stored in UTC. Weekday and hour distributions are presented in a configurable timezone. The default is `Asia/Kolkata`.

The report includes the earliest and latest publication time, the count inside the selected range, the average gap between consecutive published items, the weekday and hour counts, the most recent item, and the number of calendar days from that publication to the caller clock.

Frequency is `postsPerDay` over the span from the first to the last observed publication. It is an observed-sample statistic. `historyComplete` is true only when the provider-reported content count equals the collected count and the query was not truncated or format-filtered. Otherwise the label is `observed_sample`.

Publication hour counts are not a recommendation of the best time to post.

## 9. Content format analytics

Instagram formats are `image`, `carousel`, `video`, `reel`, and `unknown`. YouTube's collected format is `video`. Each row includes count, percentage of the analyzed sample, average likes, comments, and views where usable, engagement where the formula is valid, and coverage.

Shorts classification stays `unsupported`. A 36-second YouTube video remains `video`. Duration does not create a Shorts row. Format is not a genre. The genre field is null.

## 10. Ownership and deduplication

Ownership scopes are `owned`, `associated`, and `collaborator`. The collaborator scope includes `collaborator` and `appeared`. The default scope is `associated`.

Canonical identity is the platform plus `platformContentId`. A creator report keeps one row when two of that creator's accounts are linked to the same content. An owned association is preferred over a collaborator association when both exist. Performance for that content is not added twice.

A collaborator association keeps the evidence string `owner_id_differs_from_tracked_account`. That is an ownership difference, not proof of an official collaboration. The validation reel remains collaborator-associated and is excluded from the owned scope.

## 11. Data quality and coverage

Every account report includes:

- collected content count and the provider-reported lifetime content count
- sample coverage ratio and `complete`
- `partialCollection` when the provider count is greater than the collected count
- observation counts
- per-metric availability counts
- freshness as the age of the latest stored observation, with no freshness grade
- truncation when the sample cap is hit
- the ownership-evidence limitation
- growth sufficiency

The Instagram validation sample covers 5 of 10 provider-reported posts, so coverage is 0.5 and `complete` is false. The YouTube sample covers 5 of 34,005 provider-reported videos. Unsupported metrics stay unsupported. They are not reported as zero and they do not receive a fabricated confidence score.

## 12. Query performance and indexes

The association read is sorted by `publishedAt` descending and limited. The default cap is 500 associations. Page size is at most 25. Content rows for that page are loaded with one `$in` query. The latest snapshot per content id is one aggregation grouped after sorting `contentId` and `observedAt`. Account history uses `accountId` and `observedAt`, limited to 200 snapshots.

Existing indexes cover those reads:

- `ugc_content_association_account_published` on `accountId`, `publishedAt`
- `ugc_content_association_creator` on `creatorId`, `publishedAt`, `contentId`
- `ugc_content_snapshots_history` on `contentId`, `observedAt`
- `ugc_account_snapshots_history` on `accountId`, `observedAt`

No new index was added. Nothing was applied to the validation database or to Atlas. A truncated sample is the most recently published rows within the cap, and `dataQuality.truncated` is true.

## 13. Actual Instagram analytics output

Read from `mongodb://127.0.0.1:27018/ugc_validation` with `autoIndex: false`. The caller clock for day counts was `2026-11-30T18:00:00.000Z`.

| Metric | Result |
| --- | --- |
| Display name | `ᴠᴇɴᴋᴀᴛ :⁠^⁠)` |
| Handle | `___venkat.__.32` |
| Biography | `astrophile....` |
| Followers | 645, provider-reported |
| Following | 397, provider-reported |
| Provider-reported posts | 10 |
| Collected content | 5 |
| Owned | 4 |
| Collaborator-associated | 1 |
| Formats | 4 carousels, 1 reel, 0 images, 0 videos |
| Likes | sum 854, average 170.8, median 117, min 89, max 432, 5 of 5 |
| Comments | sum 24, average 4.8, median 3, min 2, max 10, 5 of 5 |
| Views | sum 14,879 from 1 of 5 items; the other four views are missing |
| Duration | 29.133 seconds on the reel; the four carousels have no duration |
| Highest likes | reel `3930219418973018757`, collaborator, 432 likes, 10 comments, 14,879 views |
| Lowest likes | carousel `3941108712640382891`, 89 likes |
| Follower-based aggregate | 878 / 645 × 100 = 136.12403100775194 |
| Mean of item follower rates | 27.224806201550386 |
| View-based rate | 442 / 14,879 × 100 = 2.970629746622757, one item |
| Follower growth | `insufficient_data`, one observation |
| Account observed | `2026-11-30T16:13:51.872Z` |
| Content observed | `2026-11-30T16:14:07.038Z` |
| Publication span | `2026-03-14T16:34:18.000Z` through `2026-07-14T13:46:31.000Z` |
| Days since latest publication | 139 calendar days in Asia/Kolkata at the fixed clock |
| Posting label | `observed_sample`, history not complete |

Owned content alone sums to 422 likes. The collaborator reel is not included in that owned total.

## 14. Actual YouTube analytics output

Same read-only database and clock.

| Metric | Result |
| --- | --- |
| Channel | Aditya Music, handle `@adityamusic` |
| Subscribers | 37,100,000, provider-reported |
| Lifetime channel views | 41,486,344,812, provider-reported |
| Provider-reported videos | 34,005 |
| Collected videos | 5, all owned |
| Format | 5 videos. Shorts classified: 0. The 36-second video stays `video` |
| Likes | sum 980, average 196, median 172, min 72, max 335 |
| Comments | sum 5, average 1, median 1, min 0, max 3. Two comments are a real zero |
| Collected views | sum 50,830, average 10,166, median 7,045, min 2,540, max 21,915 |
| Duration | sum 418 seconds, average 83.6, median 48, min 36, max 242 |
| Highest likes | `nSU3ez_wD-g`, 335 likes, 21,915 views |
| Lowest likes | `pI9BrrQ5S2w`, 72 likes, 2,540 views, 0 comments |
| View-based aggregate | 985 / 50,830 × 100 = 1.9378319889828841 |
| Mean of item view rates | 2.2306801499542077 |
| Subscriber-based aggregate | 985 / 37,100,000 × 100 = 0.002654986522911051 |
| Subscriber growth | `insufficient_data`, one observation |
| Account observed | `2026-11-30T15:55:44.919Z` |
| Video metrics observed | `2026-11-30T15:55:45.468Z` |
| Publication span | `2026-11-30T10:03:29.000Z` through `2026-11-30T13:23:07.000Z` |
| Observed posts per day | 36.066121222240774 across that 3 hour 19 minute window |
| Posting label | `observed_sample`, 5 of 34,005 videos |

That posts-per-day figure is the five collected uploads divided by the short span between them. It is not the channel's historical posting rate.

## 15. Financial safety review

`reviseSettledCharge` still updates an execution amount before the budget day. New callers no longer reach that path. A call without `allowLegacy: true` returns `legacy_charge_revision` and writes nothing.

The recoverable path remains `applyChargeRevision`.

Remaining legacy call sites, all in tests, pass `allowLegacy: true` so the old contract stays documented:

- `test/ugcDurableExecution.test.js`, including the over-cap rejection that does not apply
- `test/ugcContentPersistence.test.js`, which checks that a revision does not add a snapshot
- `test/ugcChargeRevision.test.js`, which checks the same over-cap rejection and then uses `applyChargeRevision`

No script, route, engine, or sync service calls `reviseSettledCharge`. The validation ledger was not revised.

After the analytics read, the ledger was still:

- reserved $0.50
- settled $0.003233
- both original failed executions have `actualUsd` null, charge `unknown`, budget `unsettled`
- retry authorization `phase-1f2-instagram-retry` is `closed`, both remaining uses 0, reason `completed`

## 16. Tests executed and results

Disposable databases and sanitized fixtures, except the separate read-only check of the validation database. `npm test` was not run because it loads the application `.env`.

| Suite | Result |
| --- | --- |
| `test/ugcAnalytics.test.js` | 7 passed |
| `test/ugcChargeRevision.test.js` | 3 passed |
| `test/ugcProviders.test.js` | 9 passed |
| `test/ugcDurableExecution.test.js` | 23 passed |
| `test/ugcLiveValidation.test.js` | 4 passed |
| `test/ugcIdentityReconcile.test.js` | 4 passed |
| `test/ugcCreatorManagement.test.js` | 9 passed |
| `test/ugcProfileUrl.test.js` | 3 passed |
| `test/ugcAdminFoundation.test.js` | 6 passed |
| `test/ugcContentPersistence.test.js` | 11 passed |
| `test/ugcIngestion.test.js` | 11 passed |
| `test/ugcSynchronization.test.js` | 13 passed |

The analytics tests cover both platforms, latest-snapshot selection, a cutoff, two observations that are not double-counted, averages and medians, the YouTube lifetime view count, zero versus missing comments, a hidden subscriber count, unsupported Shorts, both engagement formulas, a zero denominator, insufficient growth, a decrease, a zero starting value, publication time kept apart from observation time, partial coverage, collaborator deduplication, ownership filters, formats, posting frequency, pagination, a 26-row page rejection, sample truncation, archived access, and financial isolation.

The validation database still has 2 account snapshots, 5 Instagram content rows, 5 YouTube content rows, 10 associations, 10 content snapshots, and 3 completed ingestions.

## 17. Existing application impact

No HTTP route was added. Live execution, live synchronization, and cron registration stay disabled. `UGC_ENABLED` was not changed. Analytics does not start a provider request when it is called.

The new financial guard changes only callers of `reviseSettledCharge` that do not pass `allowLegacy: true`. Those callers now receive `legacy_charge_revision` instead of a ledger write. Existing tests that still exercise the old behavior opt in explicitly.

## 18. API expenditure

**$0.** No external API was called. Additional out-of-pocket expenditure is ₹0.

## 19. Outstanding limitations

- Each validation account has one account snapshot, so follower and subscriber growth cannot be calculated yet.
- The Instagram sample is 5 of 10 provider-reported posts. The YouTube sample is 5 of 34,005 provider-reported videos. Older content outside those collections is not in the averages.
- Instagram views exist for one reel. The four carousels have missing views, so a view-based rate does not represent the whole sample.
- The account snapshot and the content snapshots are not the same timestamp, so follower and subscriber denominators are not exactly aligned with the content observations.
- Collaborator means an owner-id difference, not a verified collaboration.
- Shorts classification is unsupported. Saves, shares, and reposts are unsupported.
- The YouTube posts-per-day figure describes only the five collected uploads.
- `reviseSettledCharge` can still write an execution before the ledger when a test passes `allowLegacy: true`. Production callers must use `applyChargeRevision`.
- The unresolved $0.50 reservation remains. Phase 0E remains blocked. Genre classification was not started.

## 20. Recommended next phase

Stop here. Do not expose these contracts through an HTTP route, enable live synchronization, repair the existing ledger, or start genre classification without a separate owner approval.

A later approved phase can serve this contract through a read-only admin query. It should not submit a provider request, and it should leave the unresolved $0.50 reserved.
