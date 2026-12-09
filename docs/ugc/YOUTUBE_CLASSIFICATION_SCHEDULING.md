# YouTube genre classification scheduling

Decision (PR #138 supersedes PR #134): **one dedicated cron, `/api/cron/ugc-youtube-genres` (every minute)**, which
runs `handleYouTubeGenreRequest`. The dispatcher (`/api/cron/ugc-dispatch`) no longer classifies YouTube.

## Why this architecture
- Before: YouTube classification ran only on even 5-minute dispatcher slots, one video per run (about 144 a day), and
  slow collection runs could skip it. Instagram classification also lost its slot whenever YouTube ran.
- A dedicated invocation gives YouTube its own time budget (30 s, hard-capped steps of at most 15 s each, so it stays
  inside the 60 s function limit) and takes nothing from Instagram or collection.
- Rejected: keeping a second, batch-in-dispatcher path next to the cron. Two schedulers for one queue double the
  paid-call paths and make the rate impossible to reason about. The dispatcher variant was removed from #138.

## What #138 adds on top of #134
- `runYouTubeClassification` batch size is configurable and bounded: `UGC_YOUTUBE_GENRE_BATCH` (default 2, max 4);
  candidate search `UGC_YOUTUBE_GENRE_CANDIDATES` (default 20, max 50).
- A failed or slow search for unqueued videos no longer hides itself: queued videos still run and the result carries
  `candidate_scan_failed` when nothing else happened.

## Gates (all must pass; none is bypassed)
Dispatcher flag, production database gate, emergency stop and automation settings, `UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED`,
and the recorded YouTube approval (`youtube_written_approval`, derived-metrics policy version, project and client,
use case `content_categorization`). Without the approval nothing is queued, processed or charged.

## Concurrency, retries, quota, duplicates
- Attempts are unique per content (`contentId` unique index); each is claimed with a lease. Expired leases are
  recovered by `recoverExpiredLeases`. Overlapping invocations cannot classify the same video twice.
- Provider rate limit before submission: the attempt is deferred with backoff, without consuming its single attempt.
- Ambiguous submission (request may have been charged): never retried automatically (`MAX_ATTEMPTS = 1`); it is
  surfaced as `submission_unknown` for a human. This is what prevents duplicate charges.
- Every paid request takes a ledger reservation first (governed pass), so spend is bounded by the configured budget.
- Classification uses the AI provider, not YouTube Data API quota. YouTube quota is consumed only by collection
  (`youtubeWorkflow`: quota/rate-limit codes defer the account with 1/5/15/60/180 minute backoff).

## Cost note
Per-minute invocation is 1,440 runs a day. Real throughput depends on provider and database latency and has **not**
been measured in production. Start with the defaults and watch the ledger before raising the batch size.
