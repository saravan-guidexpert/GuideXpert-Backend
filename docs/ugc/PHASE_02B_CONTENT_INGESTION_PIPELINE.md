# Phase 2B — Content Ingestion Pipeline and Existing Live Data Backfill

Status: **CONDITIONAL PASS.** The three succeeded live executions were ingested from their stored normalized results into the local validation database. Replaying the backfill created no duplicate content or snapshots. No provider request was made.

Verification date: 30 November 2026.

No Instagram, YouTube, or Gemini request was sent. No Atlas database was opened. No `.env` change, feature-flag change, cron job, admin route, frontend change, or production deployment was made. Actual API expenditure is $0. Additional out-of-pocket expenditure is ₹0.

## 1. Phase verdict

Provider execution status and ingestion status are now separate. A succeeded execution stays succeeded if ingestion stops, and a failed ingestion does not submit the provider again. The local backfill stored the Instagram profile, five Instagram content items, the YouTube channel, and five YouTube videos at the original observation times.

The first content apply stopped on one reel because its stored duration, 29.133 seconds, was not an integer. Duration validation now accepts a positive finite number and keeps that exact value. The following apply stored the reel. A further apply replayed all three executions and left the counts unchanged.

## 2. Architecture and ingestion flow

`ingestExecution` reads one execution from the database. It does not accept a caller-supplied provider result. The stored `result` is fingerprinted. Profile and content records are passed to the Phase 2A persistence functions with each record's own `retrievedAt`.

```text
succeeded execution
  -> reject failed, ambiguous, cancelled, or unsupported operations as skipped
  -> claim one ingestion row
  -> re-read the stored result and refuse it if the fingerprint changed
  -> persistAccountMetrics for a stored profile
  -> persistNormalizedResult for a multi-item content batch that shares one observation time
  -> persistContentItem when recovery or a single item needs its own step
  -> mark completed, partially_completed, or failed
  -> leave the provider execution status unchanged
```

YouTube Shorts stay `unsupported`. A 36-second video is stored as `video`.

## 3. Files created and modified

Created:

- `models/UgcIngestion.js`
- `services/ugc/ingestion/fingerprint.js`
- `services/ugc/ingestion/orchestrator.js`
- `services/ugc/ingestion/target.js`
- `scripts/ugcIngestExecutions.js`
- `test/ugcIngestion.test.js`
- `docs/ugc/PHASE_02B_CONTENT_INGESTION_PIPELINE.md`

Modified:

- `services/ugc/persistence/ingest.js`, to record relationship evidence and to allow tests to stop after association or snapshot creation
- `services/ugc/persistence/validate.js`, so a fractional duration is stored as that number
- `models/UgcContentAssociation.js`, adding `relationshipEvidence`
- `scripts/ensureUgcContentIndexes.js` and `docs/ugc/UGC_INDEX_RUNBOOK.md`, adding the two ingestion indexes

Not modified: the execution engine, budget settlement code, provider adapters, routes, `.env`, flags, cron configuration, and frontend files.

## 4. Ingestion lifecycle

| Status | Meaning |
| --- | --- |
| `pending` | The row exists and has not been claimed |
| `processing` | One worker holds the claim |
| `completed` | Every stored profile and content item was persisted |
| `partially_completed` | At least one item was stored and at least one item failed |
| `failed` | Nothing from this attempt was stored, or the account was ineligible |
| `skipped` | The execution is not a succeeded supported operation |

The provider execution keeps its own status. Ingestion stores attempt count, claim owner, claim expiry, start and completion times, a sanitized error, completed item keys, failed item keys, and the last recovery step.

## 5. Idempotency and concurrency controls

`ugc_ingestions_execution` is unique on `executionId`. A claim is a conditional update from `pending`, `failed`, `partially_completed`, or an expired `processing` row. A live lease returns `claim_rejected` to the other worker. Completion and progress writes must still hold the same claim token, so a stale worker cannot finish the row.

A completed ingestion whose stored result fingerprint still matches returns `replayed` and does not write another snapshot. If the stored result hash changes after completion, ingestion returns `result_changed` and leaves the existing snapshot in place. The execution document, including `result`, is not written by ingestion.

## 6. Crash recovery behaviour

Persistence can stop after the content row, after the association, or after the snapshot. The orchestrator can also stop between items or after the snapshots and before the ingestion row is marked completed. The claim lease expires, another call claims the same ingestion, and the unique content and snapshot keys make the repeated writes return the existing rows.

A persistence retry reads the stored execution. It does not call an adapter and does not reserve budget.

## 7. Local backfill commands

The command does not load `.env` and does not read provider credentials. It refuses a remote URI, a database other than `ugc_validation`, and any execution id outside the three allow-listed ids.

```bash
MONGODB_URI=mongodb://127.0.0.1:27018/ugc_validation node scripts/ugcIngestExecutions.js
MONGODB_URI=mongodb://127.0.0.1:27018/ugc_validation node scripts/ugcIngestExecutions.js --apply
```

The dry run printed three succeeded executions: the Instagram profile observed at `2026-11-30T16:13:51.872Z`, five Instagram items observed at `2026-11-30T16:14:07.038Z`, and the YouTube channel observed at `2026-11-30T15:55:44.919Z` with five videos observed at `2026-11-30T15:55:45.468Z`. Indexes were verified before either mode wrote. The two ingestion indexes were created on this local database only.

## 8. Expected versus actual record counts

| Record | Expected | Actual |
| --- | ---: | ---: |
| Account metric snapshots | 2 | 2 |
| Canonical Instagram content | 5 | 5 |
| Canonical YouTube content | 5 | 5 |
| Content associations | 10 | 10 |
| Content metric snapshots | 10 | 10 |
| Completed ingestions | 3 | 3 |

The Instagram content ingestion took two claims because the first claim stored four items and left the fractional-duration reel unstored. The second claim stored that reel. The final counts match.

## 9. Sanitized samples of persisted live records

Instagram account `44314487500`, observed `2026-11-30T16:13:51.872Z`: handle `___venkat.__.32`, display name `ᴠᴇɴᴋᴀᴛ :⁠^⁠)`, biography `astrophile....`, 645 followers, 397 following, 10 posts. Subscribers and total views are `unsupported`.

YouTube account `UCNApqoVYJbYSrni4YsbXzyQ`, observed `2026-11-30T15:55:44.919Z`: Aditya Music, `@adityamusic`, 37,100,000 subscribers, 34,005 videos, 41,486,344,812 views. Followers and following are `unsupported`.

| Content id | Type | Owner | Published | Likes | Comments | Views | Plays |
| --- | --- | --- | --- | ---: | --- | --- | --- |
| `3941108712640382891` | carousel | tracked account | 2026-07-14T13:46:31.000Z | 89 | 2 | missing | missing |
| `3938121287152486105` | carousel | tracked account | 2026-07-10T10:51:02.000Z | 96 | 3 | missing | missing |
| `3930219418973018757` | reel | `80086680755` | 2026-06-29T13:18:34.000Z | 432 | 10 | 14879 | missing |
| `3884461590116686563` | carousel | tracked account | 2026-04-27T09:58:48.000Z | 117 | 2 | missing | missing |
| `3852770523017738323` | carousel | tracked account | 2026-03-14T16:34:18.000Z | 120 | 7 | missing | missing |
| `yYE-2GsehjQ` | video | channel | 2026-11-30T13:23:07.000Z | 172 | 3 | 6114 | unsupported |
| `pI9BrrQ5S2w` | video | channel | 2026-11-30T13:00:19.000Z | 72 | zero | 2540 | unsupported |
| `DD0bJZsUym4` | video | channel | 2026-11-30T12:00:09.000Z | 268 | 1 | 13216 | unsupported |
| `mgYU5gI2488` | video | channel | 2026-11-30T11:00:40.000Z | 133 | zero | 7045 | unsupported |
| `nSU3ez_wD-g` | video | channel | 2026-11-30T10:03:29.000Z | 335 | 1 | 21915 | unsupported |

The reel duration is 29.133 seconds. Its caption begins `Besties beyond the office`. One carousel caption is the stored character `…`. The other carousel captions are missing. YouTube descriptions are stored on the description field. YouTube plays are `unsupported`. The 36-second video remains a video, and its Shorts classification is `unsupported`. Permalinks were kept only on `instagram.com` and `youtube.com`.

## 10. Replay verification

The third apply returned `replayed: true` for all three executions. Counts stayed at 2 account snapshots, 5 Instagram content rows, 5 YouTube content rows, 10 associations, 10 content snapshots, and 3 completed ingestions. Provider execution statuses stayed `succeeded`. Their stored results were not rewritten.

## 11. Identity and ownership handling

Nine associations are `owned` because the content owner id equals the tracked account id. Evidence is `owner_id_matches_tracked_account`.

The reel association is `collaborator` because the stored owner id `80086680755` differs from the tracked account `44314487500`. The stored execution already had `collaboratorOwned: true` for that item. Evidence is `owner_id_differs_from_tracked_account`. That is an owner-id difference on the content item, not a separately verified collaboration list. The canonical content row still has one identity. Future aggregates must count `ugc_content` once and must not sum associations, or this reel would be counted once for the tracked profile and again as if it were a second owned post.

## 12. Historical timestamp verification

Snapshots use the stored `retrievedAt` values, not the backfill clock.

| Execution | Observation time used |
| --- | --- |
| `6b0da0b18a5ed4c33ebcc885` | `2026-11-30T16:13:51.872Z` |
| `6b0da0c08a5ed4c33ebcc8c6` | `2026-11-30T16:14:07.038Z` |
| `6b0d9c7f6485dc04190f76d9` profile | `2026-11-30T15:55:44.919Z` |
| `6b0d9c7f6485dc04190f76d9` videos | `2026-11-30T15:55:45.468Z` |

Content `firstDiscoveredAt` matches those observation times. Publication times are the stored provider times, including the YouTube video published at `2026-11-30T13:23:07.000Z` and the reel published at `2026-06-29T13:18:34.000Z`.

## 13. Financial record verification

Ingestion does not read or write the budget ledger. After the backfill:

| Record | State |
| --- | --- |
| `6b0d9c7f6485dc04190f76d1` | `failed`, reserved $0.10, `actualUsd` null, charge `unknown`, budget `unsettled` |
| `6b0d9c7f6485dc04190f76d5` | `failed`, reserved $0.40, `actualUsd` null, charge `unknown`, budget `unsettled` |
| Instagram budget day `2026-11-30` | limit $1.00, reserved $0.50, settled $0.003233, spending not restricted |
| Retry authorization `phase-1f2-instagram-retry` | `closed`, both remaining uses 0, reason `completed` |

`reviseSettledCharge` can leave the execution and the ledger inconsistent. It updates the execution's `actualUsd` first. If the budget-day update then fails, the function returns `budget_missing` with the execution already revised. A retry that still passes the old previous amount returns `charge_mismatch` and does not add the difference to `settledUsd`. This backfill did not call that function and did not change the ledger. The confirmed gap is recorded here only.

A later charge revision still does not create a snapshot. Snapshot identity remains the source execution id.

## 14. Tests executed and results

Disposable databases and stored fixtures only.

| Suite | Result |
| --- | --- |
| `test/ugcIngestion.test.js` | 11 passed |
| `test/ugcContentPersistence.test.js` | 11 passed |
| `test/ugcLiveValidation.test.js` | 4 passed |
| `test/ugcProviders.test.js` | 9 passed |
| `test/ugcDurableExecution.test.js` | 23 passed |
| `test/ugcIdentityReconcile.test.js` | 4 passed |
| `test/ugcCreatorManagement.test.js` | 9 passed |
| `test/ugcProfileUrl.test.js` | 3 passed |
| `test/ugcAdminFoundation.test.js` | 6 passed |

The ingestion tests cover profile, content, and YouTube ingestion, multi-item persistence, replay, a held lease and expired-lease recovery, interruption at each requested boundary, partial item failure, failed and mismatched and archived rejection, original timestamps, a missing metric, collaborator ownership, financial isolation, and remote refusal. `npm test` was not run because it loads the application `.env`.

The local counts in section 8 were read from `mongodb://127.0.0.1:27018/ugc_validation` after the backfill, separately from the disposable tests.

## 15. Actual API expenditure

**$0.** No external API was called. Additional out-of-pocket expenditure is ₹0.

## 16. Existing application impact

The live execution factories still refuse to run. No cron, route, or admin execution endpoint was added. `UGC_ENABLED` was not changed. The local validation database now contains the ingested rows and two new indexes. Atlas was not modified.

## 17. Outstanding blockers

- The original $0.50 reservation is still unresolved.
- `reviseSettledCharge` can update an execution charge without updating the budget day if the day write fails. It was not changed in this phase.
- Collaborator means an owner-id difference, not a verified collaboration roster.
- Saves, shares, and reposts remain unsupported. YouTube Shorts remain unsupported.
- Analytics calculations and genre classification are not implemented.
- Phase 0E remains blocked.
- Ingestion is a command. It is not called automatically when an execution succeeds.

## 18. Recommended next phase

Stop here. Do not start Phase 2C without a separate owner approval.

A later phase can calculate growth and engagement from these snapshots, counting each content id once. It should not submit a provider request, and it should leave the unresolved $0.50 reserved. Any repair of the charge-revision gap needs its own approval before a ledger write.
