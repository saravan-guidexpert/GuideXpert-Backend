# Content Studio query scaling

## Problem
`GET /api/admin/ugc/analytics/content/studio` runs one aggregation over every stored content association, with several
per-row `$lookup` stages (accounts, creators, content, snapshots, classifications) before it counts and pages. Cost
grows linearly with the library. At 35,000 posts it was about 8 s locally and exceeded the 20 s database limit on a real
deployment (503 `ugc_db_timeout`).

## Done (this PR) - measured on 5,000 Instagram + 30,000 YouTube synthetic posts, local in-memory MongoDB
| Change | All platforms |
|---|---|
| Baseline | ~8.0 s |
| Separate Instagram / YouTube paths (YouTube skips Instagram-only activity data and the classification lookup) | ~5.6 s |
| Eligible accounts and creators read once and attached from memory instead of two lookups per row (falls back to lookups above 1,500 accounts) | ~3.8 s |

Results are unchanged (existing studio/analytics/deletion tests plus new path-agreement and exclusion tests).
`UGC_STUDIO_MAX_TIME_MS` (default 25000, 5000-45000) sets the database limit.
Still linear in library size and measured only on synthetic data; a remote database is slower.

## Done since: batched engine (docs/ugc/PERFORMANCE_AUDIT.md)
The default engine (`services/ugc/analytics/contentStudioBatched.js`) no longer joins per row. It reads associations by
indexed account id, then content, snapshots (`$topN` per post) and classifications by id in bounded parallel batches,
filters and ranks in memory, and reads only the page in full. On the 36,000-post benchmark library the all-platform
studio went from about 4.2 s to about 0.43 s (median, in-memory MongoDB). The aggregation above remains as a fallback
(`UGC_STUDIO_ENGINE=aggregate`, and automatically above 1,500 accounts) and as the test oracle. Cost is still linear in
the number of matching posts, so the read model below remains the next step if the library grows roughly tenfold.

## Not done: precomputed read model (needs approval)
A lasting fix is a materialized `ugc_content_studio_rows` collection (one row per content: card fields, latest and
previous snapshot, classification summary, creator/account ids, published/collected timestamps) so the page is an
indexed read with `skip/limit` and counts come from indexed counts.
- Freshness: rebuilt incrementally (per content, idempotent upsert) by the existing dispatcher, plus a resumable backfill.
- Safety: eligibility (account/creator active, deletion states, restricted accounts, retention) is still applied at
  read time against the small live account list, so deletions take effect immediately even if rows lag.
- Activity-window values (`updatedAtStored`, per-day "updated" calendar) depend on the request's range; they stay as a
  light per-request snapshot read, used only when those filters are on.
- Rollout: behind `UGC_STUDIO_READ_MODEL` (default off), with the aggregation as fallback. Acceptance test: for the same
  fixtures, the read-model response equals the aggregation response.
- **Requires approval:** the backfill writes a new collection in the production database (no existing records change),
  and adds one index set. Not started; nothing was run against any real database.
