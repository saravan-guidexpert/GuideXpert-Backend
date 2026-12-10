# UGC performance audit

Branch `perf/ugc-performance-audit` (backend, from main `eac27be`; frontend, from `12a9c85`). Nothing here has been
deployed, merged or run against a production database, and no provider was called.

## Summary

The slow UGC pages all paid for the same pattern: correlated `$lookup` stages that joined every stored post (36,000 in
the benchmark library) to its account, creator, content, snapshots and classification before counting and paging, or a
read per creator or account in a loop. Those reads are now set-oriented: the eligible accounts are resolved once, posts
are read by indexed account or content id in bounded parallel batches, rankings and counts are computed in memory with
MongoDB's comparison rules, and only the visible page is read in full.

- Sum of per-request medians over the 61-request harness: **37,853 ms -> 4,119 ms (-89%)** direct, and
  **51,968 ms -> 6,464 ms (-88%)** with a modelled 4 ms database round trip. All 61 requests return 200; no outbound
  network attempt was made.
- The requests that took seconds now take a few hundred milliseconds: genre workspace 6.5 s -> 0.44 s, Content Studio
  (all platforms) 4.2 s -> 0.42 s, YouTube overview 3.3 s -> 0.19 s, analytics directory for 100 creators 3.1 s ->
  0.49 s (11.3 s -> 0.57 s with the round trip, 1,976 -> 27 database commands), creator discovery 0.96 s -> 0.11 s
  (3.3 s -> 0.18 s with the round trip, 475 -> 20 commands), Instagram analytics 0.85 s -> 0.10 s.
- Every rewritten read is checked against a frozen copy of the previous code (`test/helpers/ugcLegacy/`) on a
  deliberately irregular library, with YouTube categorization off and on; planted bugs are caught.
- Seven data-accuracy bugs were found and fixed on the way (below). Each has a test that fails on the previous code.
- Two indexes are proposed with measured evidence; they are **not applied** and need approval.

## Method

- Library: `scripts/ugcPerfBenchmark.js --scale prod`, a seeded synthetic library: 120 creators, 216 accounts, 36,000 posts (6,000 Instagram, 30,000 YouTube), 84,000 post snapshots, 6,480 account
  snapshots, 4,000 classification attempts. In-memory MongoDB 7.0 on one machine, all 61 admin GET requests the UGC
  pages make, 5 runs each after one cold run, medians and p95 per request, database commands counted per request.
- Latency run: the same with `--latency-ms 2`, a proxy adding 2 ms each way between the API and MongoDB (a stand-in
  for the network hop to Atlas), 3 runs. This is where command counts show.
- Baseline: the same harness run on main `eac27be` before any change, on the same machine; the result files are not
  committed (they are machine-specific). Run the harness on `eac27be` to reproduce them.
- Reproduce: `env -i PATH="$PATH" HOME="$HOME" node scripts/ugcPerfBenchmark.js --scale prod --runs 5 --explain --out after.json --compare baseline.json`.
  `--candidate-indexes` also creates the proposed indexes, to measure them separately.
- Not verified: a live Atlas M10 cluster and real production data. Atlas adds network and disk latency the in-memory
  database does not have; the latency run models the round trips only.

## Results (median ms, 5 runs; commands per request)

| Request | Median before | Median after | Change | p95 before | p95 after | Commands |
|---|---:|---:|---:|---:|---:|---|
| shell: status | 0.3 | 0.4 | +33% (noise) | 0.5 | 0.7 | 0 -> 0 |
| shell: operator grants | 0.6 | 0.7 | +17% (noise) | 0.8 | 1 | 1 -> 1 |
| overview: summary | 1522.9 | 45.1 | -97% | 1542.3 | 46.2 | 13 -> 17 |
| overview: youtube summary | 3303.3 | 192.8 | -94% | 3326.2 | 210.9 | 2 -> 20 |
| overview: creator directory (10) | 310 | 52 | -83% | 323 | 52.8 | 204 -> 13 |
| overview: recent content | 88.7 | 68.9 | -22% | 95.7 | 83.7 | 10 -> 10 |
| overview: top instagram content | 56.1 | 51.5 | -8% | 58.5 | 54.8 | 10 -> 10 |
| overview: top youtube content | 61.6 | 57 | -7% | 68 | 58.2 | 10 -> 10 |
| influencers: creators list (100) | 14.4 | 14.4 | +0% | 14.7 | 14.5 | 8 -> 8 |
| influencers: onboarding list (100) | 10.4 | 10.6 | +2% | 11.6 | 10.7 | 9 -> 9 |
| influencers: analytics directory (100) | 3139.7 | 491.6 | -84% | 3159.4 | 526.7 | 1976 -> 27 |
| influencers: operations overview | 6.9 | 7.1 | +3% | 8.2 | 8.1 | 8 -> 8 |
| influencers: operations history | 1.8 | 1.8 | +0% | 3.7 | 3.9 | 2 -> 2 |
| influencers: automation overview | 64.2 | 61.1 | -5% | 68 | 62.6 | 28 -> 28 |
| influencers: genre workspace | 6526.8 | 436.8 | -93% | 6730.4 | 458.5 | 22 -> 35 |
| creator: analytics | 36.8 | 35.2 | -4% | 45 | 35.5 | 20 -> 20 |
| creator: genre portfolio | 7.4 | 7.3 | -1% | 9.1 | 7.9 | 9 -> 9 |
| creator: performance | 3.2 | 3.6 | +12% | 3.5 | 3.9 | 7 -> 8 |
| creator: accounts | 0.8 | 1 | +25% (noise) | 0.9 | 1 | 5 -> 5 |
| creator: operations overview | 2.3 | 2.2 | -4% | 2.9 | 2.3 | 8 -> 8 |
| creator: operations history | 0.6 | 0.6 | +0% | 0.7 | 0.7 | 2 -> 2 |
| account: instagram analytics | 8.4 | 7.3 | -13% | 11.2 | 7.9 | 12 -> 12 |
| account: youtube analytics | 24.9 | 24.8 | -0% | 25.4 | 25 | 10 -> 10 |
| account: instagram content | 7.3 | 7 | -4% | 8.7 | 8.4 | 12 -> 12 |
| account: youtube content | 24.1 | 24.1 | +0% | 24.2 | 24.9 | 10 -> 10 |
| account: changes | 3.2 | 3.4 | +6% | 3.4 | 4.4 | 7 -> 8 |
| account: history | 1 | 1.2 | +20% (noise) | 1.2 | 1.3 | 5 -> 5 |
| account: content performance | 2.9 | 3.1 | +7% | 3.9 | 3.1 | 7 -> 8 |
| content: instagram detail | 20.1 | 20.6 | +2% | 36.5 | 36.4 | 12 -> 12 |
| content: youtube detail | 1.9 | 2 | +5% | 1.9 | 2.2 | 10 -> 10 |
| content: performance | 0.7 | 0.8 | +14% | 0.8 | 0.8 | 4 -> 4 |
| studio: all platforms | 4171.1 | 424.4 | -90% | 4233.9 | 457.6 | 5 -> 29 |
| studio: instagram | 1189.6 | 126.7 | -89% | 1375.5 | 127.6 | 5 -> 14 |
| studio: youtube | 3090.9 | 327.3 | -89% | 3125.9 | 339.5 | 5 -> 24 |
| studio: search text | 3973.7 | 445 | -89% | 4005.3 | 469.8 | 5 -> 41 |
| studio: genre filter | 1201.5 | 122.7 | -90% | 1203.7 | 124.3 | 5 -> 14 |
| studio: creator filter | 47 | 7.6 | -84% | 47.4 | 8.3 | 6 -> 13 |
| studio: creator picker | 13.3 | 12.4 | -7% | 16.1 | 13.1 | 7 -> 7 |
| instagram: accounts picker | 11.4 | 11.3 | -1% | 11.6 | 11.3 | 1 -> 1 |
| instagram: analytics (30d) | 848.9 | 98 | -88% | 856 | 100.8 | 5 -> 11 |
| youtube: creators (10) | 292.9 | 52 | -82% | 294.5 | 52.9 | 168 -> 13 |
| genre: workspace | 6472.2 | 432.3 | -93% | 6552.6 | 465.1 | 22 -> 35 |
| genre: queue | 5.8 | 5.8 | +0% | 13.4 | 13.5 | 6 -> 6 |
| genre: discovery | 964.6 | 106.3 | -89% | 967.4 | 107.5 | 475 -> 20 |
| comparison: two accounts | 37.4 | 36 | -4% | 45.9 | 37.5 | 30 -> 30 |
| comparison: history | 0.3 | 0.3 | +0% | 0.3 | 0.4 | 1 -> 1 |
| ops: providers | 6.2 | 5.9 | -5% | 6.5 | 6.6 | 3 -> 3 |
| ops: classification status | 61.1 | 60.4 | -1% | 83.1 | 62.2 | 16 -> 16 |
| ops: classification inventory | 36.8 | 36 | -2% | 38 | 37.5 | 5 -> 5 |
| ops: automation settings | 0.5 | 0.4 | -20% (noise) | 0.5 | 0.5 | 2 -> 2 |
| ops: financial summary | 2.5 | 2.4 | -4% | 2.7 | 2.6 | 15 -> 15 |
| ops: multimedia expenditure | 0.7 | 0.7 | +0% | 0.7 | 0.7 | 4 -> 4 |
| ops: multimedia authorization | 0.4 | 0.5 | +25% (noise) | 0.4 | 0.5 | 2 -> 2 |
| ops: historical upgrade | 0.3 | 0.4 | +33% (noise) | 0.4 | 0.5 | 3 -> 3 |
| compliance: summary | 42.6 | 41.4 | -3% | 60.4 | 60.9 | 10 -> 10 |
| compliance: retention impact | 38.3 | 38.4 | +0% | 62.7 | 61.5 | 7 -> 7 |
| compliance: deletion requests | 0.3 | 0.3 | +0% | 0.4 | 0.4 | 1 -> 1 |
| lifecycle: dashboard | 0.8 | 0.7 | -13% | 0.8 | 0.7 | 6 -> 6 |
| lifecycle: accounts | 88.1 | 86.7 | -2% | 90.5 | 87.5 | 7 -> 7 |
| lifecycle: deletions | 0.4 | 0.3 | -25% (noise) | 0.5 | 0.4 | 2 -> 2 |
| lifecycle: pending | 0.3 | 0.3 | +0% | 0.3 | 0.3 | 1 -> 1 |
| **Sum of medians** | **37,853.2** | **4,118.9** | **-89%** | | | |

"(noise)" marks relative changes of 15% or more that are under 2 ms. Requests the changes do not touch are unchanged
within run-to-run noise. Recent content (-22%) is the content library reading only each account's newest observation
(`9d681d4`); the three requests with one more command (creator performance, account changes, account content
performance: +0.2 to +0.4 ms) pay for the exact newest-observation reads of the same commit.

Latency run (2 ms each way added between the API and MongoDB, 3 runs), requests that changed by 10% and 5 ms or more:

| Request | Median before | Median after | Change | Commands |
|---|---:|---:|---:|---|
| overview: summary | 1574.6 | 60.4 | -96% | 13 -> 17 |
| overview: youtube summary | 3354.9 | 261.4 | -92% | 2 -> 20 |
| overview: creator directory (10) | 1157.1 | 106.9 | -91% | 204 -> 13 |
| influencers: analytics directory (100) | 11334.1 | 570.7 | -95% | 1976 -> 27 |
| influencers: genre workspace | 6664 | 509.1 | -92% | 22 -> 35 |
| studio: all platforms | 4236.4 | 506.4 | -88% | 5 -> 29 |
| studio: instagram | 1219.5 | 193.2 | -84% | 5 -> 14 |
| studio: youtube | 3089.2 | 377.2 | -88% | 5 -> 24 |
| studio: search text | 4073.1 | 542.5 | -87% | 5 -> 41 |
| studio: genre filter | 1224.7 | 188.2 | -85% | 5 -> 14 |
| studio: creator filter | 75.6 | 63.2 | -16% | 6 -> 13 |
| instagram: analytics (30d) | 854.9 | 140.9 | -84% | 5 -> 11 |
| youtube: creators (10) | 1126.2 | 110.5 | -90% | 168 -> 13 |
| genre: workspace | 6653.9 | 506.6 | -92% | 22 -> 35 |
| genre: discovery | 3259.4 | 177.1 | -95% | 475 -> 20 |
| account: content performance | 57.2 | 49.9 | -13% | 7 -> 8 |

Three unchanged requests (onboarding list, genre portfolio, studio creator picker) measured 6 to 7 ms slower in this run
with the same commands: the proxy's timing varies by about 15% over three runs. Some rewritten reads issue more, smaller
commands (Content Studio 5 -> 29) in parallel; with the round trip they remain far faster than the single large
aggregation they replace.

## Backend changes

| Commit | Change | How correctness was checked |
|---|---|---|
| `3b7838d` | Overview statistics, YouTube overview, analytics directory (one batched read for a page of creators instead of a full analytics read per creator), YouTube categories, genre workspace (parallel reads, projections, coverage from preloaded rows) | Frozen legacy copies compared on the irregular library; directory command count pinned |
| `b52d20e` | Content Studio: batched engine (`contentStudioBatched.js`) resolving accounts once, reading associations, content, snapshots (`$topN` per post) and classifications by id, filtering and ranking in memory, materializing only the page. The previous aggregation stays as a fallback: `UGC_STUDIO_ENGINE=aggregate`, and automatically above 1,500 accounts | About 95 request combinations (filters, sorts, pages, search, calendar modes, time zones, tie cases) equal to the previous aggregation with categorization off and on; both engines equal at 10,000 extra posts; the batched snapshot read is shown to use `ugc_content_snapshots_history` |
| `ecfa355` | Creator discovery: evidence for all listed accounts in a fixed number of batched reads, YouTube channels answered from one per-account studio read (475 commands to 20) | 37 filter combinations x categorization off/on equal to the previous discovery; command count pinned |
| `4ee45d1` | Instagram analytics: posts read once as sets and shared by the period summary and the leaderboard (was two correlated-lookup aggregations) | 27 periods, sorts, scopes and pages equal to the previous report (numbers to the last bits only: the previous `$group` summed rates in no fixed order); tie at the top of the leaderboard seeded |
| `9d681d4` | Newest-observation fixes (below); creator performance compares four accounts at a time; the content library reads only each account's newest observation | Regression test fails on the previous code; content library equal to the previous code on 16 requests x categorization off/on |
| `f0bd55e` | Approval-gated index script; related-content list breaks ties by `_id` | Gate, dry run and conflict tests; answers unchanged with the indexes (with the previous related-content order they differ) |

## Data-accuracy fixes

1. Account audience frozen (`3b7838d`): analytics read the oldest 200 account observations of all of a creator's
   accounts together and used the last of them as the current audience. Now the newest per account.
2. Genre coverage (`3b7838d`): coverage used the newest 500 snapshot rows of all posts together, so a creator with
   more posts lost the latest metrics of the rest. Now each post's own latest snapshot.
3. Account changes (`9d681d4`): the default 120-day window read the oldest 120 account observations; with two
   collections a day the "latest" pair was about two months old. Post metrics came from the oldest 400 observations of
   all posts together, which at two collections a day covered only the first days of the window.
4. Post performance (`9d681d4`): the oldest 120 observations of the window, so "latest" was stale.
5. Post detail (`9d681d4`): the oldest 50 post observations and oldest 200 account observations, so the detail page
   showed a post's 50th observation as current while the account page (newest 50) showed the real value.
6. Related content (`f0bd55e`): ordered by `classifiedAt` only, so ties came back in plan-dependent order.
7. Genre workspace page (frontend): a status poll that started before a filter change could replace the workspace of
   the new filters with the old one.

## Frontend changes (`wt-frontend`)

- Influencers page: every window focus reloaded all eight sources (three paginated directories, genre workspace,
  overviews). It now reloads on focus only when the last load finished more than a minute ago; explicit changes still
  reload at once.
- Influencers page: switching to or from the Tracking view reloaded all eight sources because the view was part of
  the load key. Now only the automation overview is loaded for Tracking, once per refresh.
- Genre discovery: applying filters sent the discovery request twice (once directly, once from the URL change), and
  the first answer was discarded. Now once.
- Genre workspace: changing a discovery-only filter reloaded the workspace summary, which does not depend on it.
- Genre workspace: the stale-poll race above.
- Checked and left as is: the content library already debounces search and cancels superseded requests; per-screen
  duplicate GETs are limited to `/ugc/status` (sub-millisecond), so no shared request de-duplication was added to the
  admin API client, which the rest of the admin app also uses.

Each change has a test that fails on the previous code (`UnifiedInfluencerWorkspace.ui.test.jsx`,
`GenreWorkspace.ui.test.jsx`, `genre/useGenreWorkspaceData.ui.test.jsx`). There is no visual change.

## Index recommendations (approval required, not applied)

`scripts/ugcPerformanceIndexes.js` is a dry run by default (reads the index list and document counts, writes nothing).
Creating needs `--apply` and `UGC_INDEX_APPLY=1`, and for a remote database `UGC_INDEX_REMOTE_APPROVAL=<database name>`.
It never drops or changes an index. Build during low traffic: a build takes a brief exclusive collection lock at its
start and end. Atlas can also build one replica-set member at a time (rolling build).

| Index | Serves | Plan before | Measured with the index (7 runs each, with and without `--candidate-indexes`) |
|---|---|---|---|
| `ugc_content_classifications` `{primaryGenre: 1, classifiedAt: -1, _id: -1}` partial `{active: true}` | Post detail, related content | Examines every active classification (26,973) and sorts them to return 40 | Post detail 21.2 -> 3.7 ms |
| `ugc_content` `{platform: 1, lastObservedAt: 1, _id: 1}` | Compliance summary | Reads and sorts every YouTube video (30,000) to return 100 | Compliance summary 40.4 -> 22.1 ms |

Considered and not proposed: `{publishedAt: -1, contentId: 1}` on associations would spare the content library's sort
over all associations (about 30 ms) but could flip the plan for single-creator reads; counting classifications for the
operations pages scans the collection (about 20 ms each at 27,000), which an index would only partly avoid.

## Remaining bottlenecks and risks

- Content Studio, creator discovery, the genre workspace and the analytics directory are now the slowest reads
  (0.1 to 0.5 s). Their cost still grows with the number of matching posts; at roughly ten times today's library the
  precomputed read model described in `CONTENT_STUDIO_SCALING.md` is the next step.
- Discovery considers accounts from an unsorted `find(...).limit(50)`: which 50 are considered depends on the query
  plan, and accounts beyond 50 are silently not considered. Kept as it was, for equivalence; it needs a product decision
  (an order, or paging).
- Retention impact (`/compliance/retention-impact`, 38 ms) walks `_id` order over whole collections and returns
  nothing on a library with no expired data: 84,000 post snapshots and, twice, 36,000 posts examined. The proposed
  indexes do not change it (38.0 -> 38.3 ms). The retention candidate reads in
  `services/ugc/policy/transactionalRetention.js` use the same `_id` order with `maxTimeMS: 800`; the cost grows
  linearly, so at roughly ten times the data on a cold Atlas cache they could reach that limit (an estimate, not
  measured). Not changed here: it needs its own index design and a retention test plan.
- The content library sorts every association of every account (about 30 ms at 36,000) because more than 200 accounts
  cannot use a merge sort; see the index considered above.
- Operations classification status and automation overview count classifications with a collection scan (about 20 ms
  each at 27,000).
- At the time of writing, open backend PR #122 (`fix/ugc-sync-default-and-coverage`) edits `contentStudio.js`, `directory.js`, `index.js`,
  `instagram.js`, `youtubeOverview.js` and `intelligence.js`. Expect conflicts; whichever lands second must re-run
  `test/ugc*.test.js`, which includes the equivalence tests.
- Not verified on Atlas M10 or with production data.

## Tests and checks

- Backend UGC suite, as CI runs it (`node --test --test-concurrency=2 test/ugc*.test.js`): 711/711 pass, 111 suites, 0 skipped.
- New backend tests: `ugcPerformanceEquivalence`, `ugcContentStudioEngines`, `ugcInstagramAnalyticsEquivalence`,
  `ugcContentLibraryEquivalence`, `ugcNewestObservations`, `ugcPerformanceIndexes`; frozen oracles in
  `test/helpers/ugcLegacy/`. Each accuracy fix's test was also run against the previous code and fails there.
- Whole backend test command (`npm test`: every `test/*.test.js` and the integration suites, which include the
  permission and safety tests outside the UGC pattern): 2,135 of 2,149 pass. The 14 failures are in the chatbot
  college predictor, CRM activity and assignment, JEE mock results, lead insights and WhatsApp configuration tests;
  the same 14 fail on main `eac27be` in the same environment, and this change touches no file outside the UGC
  services, scripts, tests and docs.
- No route, permission, dependency or schema index was added or changed. New environment variables: `UGC_STUDIO_ENGINE`
  (optional; unset means the batched engine) and, for the index script only, `UGC_INDEX_REMOTE_APPROVAL`.
- Frontend: `npm test` 306/306, `vitest run` 221/221 (26 files), `vite build` succeeds; frontend CI runs the UGC part
  of the first two and the build. ESLint is clean on the changed files; the project-wide run reports 328 errors, all in
  files this change does not touch (lint is not part of CI).
- Benchmark harness: no outbound network attempt in any run; it deletes provider keys and database URIs from its
  environment before starting.

## Rollback

- Content Studio: set `UGC_STUDIO_ENGINE=aggregate` to return to the previous aggregation without reverting code (an
  environment change; on Vercel it applies from the next deployment).
- Everything else: revert the commit; each one is self-contained.
