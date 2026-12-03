# Phase 6E.2 — Twice-daily schedule and historical performance

Status: integrated on the isolated local application and stopped at the live approval boundary. The twice-daily pilot is not issued. Production scheduling is not activated. `vercel.json` was not changed. No provider was called. Additional paid spend is ₹0.

Phase 6E originally prepared one daily trigger, `15 2 * * *`, which is 02:15 UTC and 07:45 Asia/Kolkata, for the unissued 24-hour pilot `phase-6e-instagram-recurring-pilot`. That record stays. This phase does not rewrite it and does not widen any existing 24-hour or 12-hour authorization.

## Schedule

The existing scheduler is extended. `twice_daily_ist` is the proposed default for a new authorization. The other policies are once daily, every 48 hours, every 72 hours, weekly, and manual only.

Asia/Kolkata is UTC+5:30 and does not use daylight saving. The morning window opens at 06:00 and the afternoon window opens at 16:00. Those are not a fixed 12-hour period. The daytime gap is 10 hours and the overnight gap is 14 hours.

A full collection start must be at least 10 hours after the previous full collection start. An influencer can have at most two scheduled full syncs on one IST calendar day, and at most two full collection starts that day including a manual start. A deferred reservation that has not been submitted does not count as a start.

Occurrence keys:

- `scheduled:<accountId>:<authorizationKey>:<IST-date>:morning`
- `scheduled:<accountId>:<authorizationKey>:<IST-date>:afternoon`

Timestamps are stored in UTC and shown in Asia/Kolkata. A repeated cron finds the same key and does not create another operation. A missed window does not create historical catch-up operations. The permissible late window is four hours: morning [06:00, 10:00) and afternoon [16:00, 20:00). If a late morning start would put the afternoon inside that window after the 10-hour gap, the afternoon occurrence is created with `notBefore` and the dispatcher waits. If the earliest legal start is at or after the window close, that occurrence is skipped. Spacing is not bypassed to force two collections.

Manual collection uses the same frequency, spacing, and financial limits and cannot overlap an active sync. Block reasons include `minimum_spacing`, `daily_collection_limit`, `daily_schedule_limit`, `synchronization_in_progress`, `budget_blocked`, `window_not_open`, `first_occurrence_review_required`, and `authorization_exhausted`.

A cadence-less authorization, including a 12-hour or 24-hour record, stays on the original path. Saving `twice_daily_ist` against a 24-hour authorization returns `schedule_outside_authorization` and does not shorten the stored interval.

The dispatcher still runs every five minutes. Before a delayed submission it revalidates the window. If the window has elapsed, the occurrence is cancelled and no provider request is created. The same dispatch pass then calls the existing `reserveDueOccurrences` service for one due account. A bounded scheduler batch of five can leave a sixth eligible account unprocessed; the five-minute dispatcher reserves that account while its window is still open. Recovery does not wait for the next `30 0,10 * * *` trigger, and it does not create another execution engine. The production gate stays fail-closed. Simulation runs only on a disposable database. No change to the proposed cron expressions is required.

Proposed cron, documentation only:

```json
[
  { "path": "/api/cron/ugc-schedule", "schedule": "30 0,10 * * *" },
  { "path": "/api/cron/ugc-dispatch", "schedule": "*/5 * * * *" }
]
```

UTC 00:30 is 06:00 Asia/Kolkata. UTC 10:30 is 16:00 Asia/Kolkata.

## Historical comparison

Comparisons use stored observations only. A successful observation still appends a snapshot, including when the values are unchanged. Replaying the same source execution does not insert a second snapshot. Missing, genuine zero, unchanged, decrease, and stale are separate states. Negative deltas stay negative. Full provider payloads and media are not stored.

The read-only service compares previous versus latest, morning versus afternoon, previous afternoon versus current morning, the previous day, 7 days, 30 days, and a bounded custom range. Follower percentage is unavailable when the previous follower count is missing or zero. Following and provider-reported post counts use the same delta rules.

For each canonical content id the service reports likes, comments, views, and interaction deltas, a percentage when the previous value is usable, and view and interaction velocity from the actual elapsed hours. Aggregates include only posts with a valid metric at both ends. The response includes the matched count, newly discovered items, items missing from the latest sample, coverage, the interval, and whether the sample is partial or complete.

An unknown content id is not treated as recently published. Publication time decides that. Leaving the latest five-item window is not deletion and is not continued monitoring. Collaborator content is not owned. If the reported post count grows by more than five, or five new items appear while the reported post count also grew, the response warns that the five-item sample may be incomplete. That warning does not buy another collection.

Momentum requires at least three observations and two successive velocities. The material change is 10 percent.

| State | Rule |
| --- | --- |
| insufficient_data | Fewer than three observations, or an interval has no elapsed time |
| declining | The latest interval reduced the total |
| slowing | Both velocities are positive and the latest is at least 10 percent lower |
| accelerating | The latest velocity is at least 10 percent higher and the total did not fall |
| stable | The remaining cases |

The regression case is 1,000 views in 10 hours (100 per hour) followed by 1,260 views in 14 hours (90 per hour). That is slowing. The total rose.

Follower-based engagement is `(likes + comments) / followers * 100`, averaged across eligible items, with coverage. View-based engagement is calculated only where views exist. A missing view is not zero and a zero denominator is not used. The two rates are not combined into one ranking. The trend is in percentage points and is insufficient when the compared samples are not the same content ids.

Insights are deterministic sentences from stored numbers. Each one carries the metrics, timestamps, duration, sample size, and coverage limit. They do not claim a cause. Gemini is not called.

## APIs

These routes are on the existing UGC admin router. They require the same session and UGC permission. They do not start a collection. YouTube derived performance stays withheld.

- `GET /api/admin/ugc/creators/:creatorId/analytics`
- `GET /api/admin/ugc/accounts/:accountId/changes`
- `GET /api/admin/ugc/accounts/:accountId/history`
- `GET /api/admin/ugc/accounts/:accountId/content`
- `GET /api/admin/ugc/content/:contentId/performance`

Queries are bounded: a range of at most 366 days, a default lookback of 120 days, and a page size of at most 25. Account snapshots are limited to 120, content associations to 50, content snapshots to 400, and synchronizations to 40. Responses use projections.

## Frontend

The account and content pages keep the current UGC layout and add a performance panel. `?performanceFixture=1` shows a labelled fixture. Those numbers are not live account data. The fixture proves 100 views per hour over 10 hours, then 90 views per hour over 14 hours, a slowing state, a missing metric that is not shown as zero, a stale item outside the latest sample, a collaborator that is not owned, and a failed attempt that does not replace the last success.

The isolated API was restarted from `.ugc-validation/start-operational-api.js` and listens on `127.0.0.1:5119` with `ugc_validation`. The frontend was restarted with `npm run dev:ugc-local`, so `http://localhost:5173` proxies `/api` to port 5119. The Atlas process on port 5050 was left running and was not used. `?performanceFixture=1` was not used for this verification.

A content observation recorded during the same collection can land up to two minutes after its account snapshot. The account comparison includes that observation. It does not pull in a later collection.

## Financial limits

Per-sync caps stay $0.10 profile, $0.40 content, and $0.50 combined. `DEFAULT_LIMITS.maxAccountDayUsd` and `maxProviderDayUsd` stay $0.50 for every account. The unissued pilot proposes a separate daily account cap of $1.00 and a provider allowance of $1.00, stored only on `phase-6e2-instagram-twice-daily-pilot` when it is issued. Those fields are rejected on any other cadence or at any other amount. A third $0.50 reservation against the $1.00 cap is `budget_blocked`. A third full start on the same IST day is `daily_collection_limit`. Accounts without the pilot fields remain blocked at $0.50.

The historical exposure is counted once. Executions `6b0d9c7f6485dc04190f76d1` ($0.10) and `6b0d9c7f6485dc04190f76d5` ($0.40) are still `chargeState: unknown`, `actualUsd: null`, and `budgetStatus: unsettled`. The 30 November budget day still holds `reservedUsd` 0.50. The 2 December and 3 December budget days have `reservedUsd` 0 and `settledUsd` 0.003233 each. Today's daily-cap check uses today's reservation, not the November reservation plus the historical exposure. Estimates, actuals, provisional amounts, reservations, platform usage, and remaining allowance stay distinct.

These figures are estimates, labelled `estimate_not_authorization`, not an authorization:

| Estimate | USD |
| --- | --- |
| One full sync from history | 0.003233 |
| Two full syncs in a day | 0.006466 |
| 30 days, one influencer | 0.19398 |
| Historical exposure included in planning | 0.50 |
| Combined planning when preflight is present | 0.69398 |

Missing preflight returns `preflight_failed`. Additional paid spend is ₹0.

## Storage

These sizes are one representative fixture document, not a production measurement.

| Document | BSON bytes |
| --- | --- |
| Account metric snapshot | 936 |
| Content metric snapshot | 585 |
| Occurrence key | 115 |

Existing indexes already cover account plus `observedAt`, content plus `observedAt`, source execution, platform content identity, and operation request key. Two indexes were added on the models for disposable databases: synchronizations by account and `startedAt`, and content associations by account and `firstObservedAt`. They were not built on `ugc_validation`. History reads stay bounded. Nothing is deleted for retention.

## Unissued twice-daily pilot

Do not convert the 24-hour three-occurrence pilot. The new proposal is also unissued and was not written to `ugc_validation`.

| Field | Value |
| --- | --- |
| Key | `phase-6e2-instagram-twice-daily-pilot` |
| Account | `6b0d9c7f6485dc04190f76c8` / `___venkat.__.32` / `44314487500` |
| Occurrences | 3 scheduled, pilot only |
| Windows | 06:00 and 16:00 Asia/Kolkata |
| Spacing | 10 hours minimum, at most 2 full collections per IST day |
| Items | 5 |
| Operations | 1 profile and 1 content per occurrence |
| Caps | $0.10 / $0.40 / $0.50 per occurrence; proposed daily account cap $1.00 and provider allowance $1.00 for this pilot only |
| New exposure | $1.50 |
| Historical exposure | $0.50, persisted only when issued |
| Combined potential | $2.00 |
| Expiry | 7 days, no renewal |
| Fallback and resubmission | none |
| Paid spend | ₹0 |

The long-term product cadence is two collections a day. The cap of three is only this pilot. `continuationApproved` stays false, so the first occurrence must be reviewed before the other two.

Approval steps, in order:

1. Confirm `phase-6e-instagram-recurring-pilot` remains unissued and its 24-hour record is not converted.
2. Review the first full collection before any later occurrence. `continuationApproved` stays false until that review.
3. Persist historical execution ids `6b0d9c7f6485dc04190f76d1` and `6b0d9c7f6485dc04190f76d5` and the $0.50 amount on the authorization at issuance. Constants are not approval.
4. Issue `phase-6e2-instagram-twice-daily-pilot` only after that evidence is stored, for administrator review, with 3 occurrences, 10-hour minimum spacing, and a 7-day expiry.
5. Keep the global daily cap at $0.50. Approve the $1.00 account cap and $1.00 provider allowance only for this pilot at issuance. They are not active before that approval.
6. Add the proposed cron only in a separate production change. `vercel.json` is not part of this preparation.
7. Set no scheduler, dispatcher, or provider execution flag from this preparation.

## Live validation read

Read-only on 3 December 2026. Nothing was written.

| Record | Instagram | YouTube | Collection-wide |
| --- | --- | --- | --- |
| Accounts | 1 | 1 | 2 |
| Account snapshots | 3 | 1 | 4 |
| Content | 5 | 5 | 10 |
| Content snapshots | 15 | 5 | 20 |

Instagram account snapshots: `2026-11-30T16:13:51.872Z` followers 645, following 397, posts 10; `2026-12-02T18:41:50.174Z` followers 642, following 395, posts 10; `2026-12-03T06:48:28.958Z` followers 642, following 395, posts 10. The latest pair has a follower change of 0. Five items were collected. Latest likes sum to 854 and comments sum to 24. Reel `3930219418973018757` views are 14,893 after 14,892, a view delta of +1. The other four items have no view count. Stored authorizations are only the two consumed Phase 6D keys. Both unknown charges remain failed, `actualUsd` null, charge unknown, and unsettled.

## Tests

Each file ran in its own process. Providers were mocked.

| Check | Result |
| --- | --- |
| `test/ugcTwiceDailySchedule.test.js` | 7 passed |
| `test/ugcHistoricalPerformance.test.js` | 6 passed |
| `test/ugcScheduledSynchronization.test.js` | 6 passed |
| `test/ugcOperationBinding.test.js` | 9 passed |
| `test/ugcSynchronization.test.js` | 13 passed |
| `test/ugcOperationalControls.test.js` | 6 passed |
| `test/ugcProductionSafety.test.js` | 11 passed |
| Frontend vitest | 70 passed in 11 files |
| `npx vite build` | succeeded in 4.64s |

The twice-daily file covers the morning and afternoon keys, a repeated cron, the 10-hour deferral, a skipped afternoon, a 12-hour authorization that stays inactive, a 24-hour authorization that is not widened, budget blocking, manual spacing, and a fourth occurrence refused after the three-occurrence pilot. The historical file covers the 10-hour then 14-hour slowing regression, engagement, discovery, and the fixture document sizes above.

## Integration check on 3 December 2026

The restarted API and the port 5173 proxy both returned HTTP 200 for the account changes route and the reel performance route. The pages were opened without `performanceFixture=1`.

| Check | Stored result |
| --- | --- |
| Followers | 642 to 642, delta 0 |
| Following | 395 to 395 |
| Provider-reported posts | 10 |
| Collected content | 5 |
| Likes / comments | 854 / 24 |
| Reel `3930219418973018757` | 14,892 to 14,893, delta +1 |
| Account elapsed time | 43,598,784 ms, 12.110773333333333 hours, from `2026-12-02T18:41:50.174Z` to `2026-12-03T06:48:28.958Z` |
| Reel elapsed time | 43,600,993 ms, 12.111386944444444 hours, from `2026-12-02T18:42:16.726Z` to `2026-12-03T06:48:57.719Z` |
| Earlier reel interval | 50.46935777777778 hours, 14,879 to 14,892 |
| Follower engagement | mean 27.35202492211838, denominator 642 |
| Unavailable views | 4 of 5 items, reason `missing_endpoint` |
| Stale | none of the current five; stale means absent from the latest sample |
| New content | 0 |

The completed 3 December synchronization `6b110f089b3c18da2cffaf3b` has `startedAt: null` and `completedAt: 2026-12-03T06:48:56.374Z`. The record was not edited. A completed full synchronization with executions now counts from `completedAt` when `startedAt` is absent, so the spacing guard sees that collection.

The last full collection’s first execution is profile run `1Ohbx5jXgdpM0qzlS`, started at `2026-12-03T06:48:21.607Z` (12:18:21 IST). The content run `MokI5VWyC7lg9Lth0` started at `2026-12-03T06:48:30.646Z`. Ten hours after the earlier execution start is `2026-12-03T16:48:21.607Z`, 22:18:21 IST, after the afternoon window closes. Earliest eligible collection: `2026-12-04T00:30:00.000Z`, 4 December 2026 at 06:00 Asia/Kolkata. The spacing guard uses the synchronization `completedAt` of `2026-12-03T06:48:56.374Z` because `startedAt` is null. That is 35 seconds later and selects the same next window.

## Local automatic execution

`node scripts/ugcLocalPilotWatch.js` prints the inactive plan and does not connect to a database. It does not start a timer, including when someone passes `--arm --approve phase-6e2-local-pilot`. The plan reuses `reserveDueOccurrences` and `dispatchDurableOperations` on a five-minute interval.

The local API process and the watch process must both stay running. If the Mac sleeps or either process stops, the interval does not fire. After they return, the existing scheduler creates an occurrence only while its window is open. A closed window is skipped and is not caught up. `continuationApproved: false` pauses new occurrences after the first one until ingestion, settlement, and analytics are reviewed. An already submitted run stays in the database and the dispatcher can still settle it. No paid worker is required.

## Remaining blockers

The pilot is not issued. The cron is not registered. Production flags are unset. `.ugc-local-credential` is not present, and the stored UGC administrator is `admin` (`6b10fbcb92d8aa236923a91e`) rather than `ugc-local-operator`. The password was not reset and the validation database was not written. Atlas `npm run dev` on port 5050 was left running and was not used.

## Owner approval required

Approve one action: issue and locally arm `phase-6e2-instagram-twice-daily-pilot` for `___venkat.__.32`, with the pilot-only $1.00 daily account cap and $1.00 provider allowance, the named $0.50 historical exposure, three occurrences, and the first collection no earlier than 4 December 2026 at 06:00 IST. Pause after that first occurrence. Do not register production cron and do not raise the global $0.50 cap.
