# Phase 2A — UGC Content Persistence and Historical Metric Snapshots

Status: **CONDITIONAL PASS** for offline persistence. Instagram and YouTube normalized records can be stored, replayed, and queried from a disposable database. No analytics calculations were added. This is not production-ready.

Verification date: 30 November 2026.

No Instagram, YouTube, or Gemini request was sent. No Atlas database was opened. No production deployment, `.env` change, feature-flag change, cron job, admin execution route, or frontend change was made. The original unresolved $0.50 reservation was read after index creation and was not modified. Actual API expenditure for this phase is $0.

## 1. Phase verdict

The backend can now persist a verified account observation and the content returned for that account. Repeating the same source execution does not create a second content row or a second metric snapshot. A later observation with a lower count is stored beside the earlier one. A missing metric is stored as missing and does not replace an earlier present value.

The persistence service is not connected to the execution engine. It does not submit provider work, and it does not reopen the closed Phase 1F.2 retry authorization.

## 2. Architecture

Normalized profile and content objects from the existing Instagram and YouTube contracts are the only input. The service checks the tracked account, the source execution, and each field, then writes four collections:

```text
succeeded execution
  -> verified account id must match the profile id
  -> upsert one content row by platform + platform content id
  -> upsert one association for the tracked account
  -> insert one account snapshot and one content snapshot per source execution
  -> replay of that execution returns the existing snapshot
```

Account metadata and counts live on the account snapshot. Content performance lives on the content snapshot. The canonical content row keeps the latest known text and publication data, while older snapshots remain. Future growth, frequency, format, and comparison queries can read these histories. This phase does not calculate them and does not store a genre.

## 3. Data models and relationships

| Collection | Role |
| --- | --- |
| `ugc_content` | One row per platform content id. Schema version 1. Owner platform id, type, title, caption, description, public permalink, publication time, duration, first and last observation times, provider, and source executions |
| `ugc_content_associations` | One row per tracked account and content row. Relationship is `owned`, `collaborator`, or `appeared` |
| `ugc_account_metric_snapshots` | One historical account observation per source execution |
| `ugc_content_metric_snapshots` | One historical content observation per source execution and content row |

A content row does not belong to every creator who has seen it. The owner is `ownerPlatformAccountId`. Each tracked account gets its own association. Creator history is the association index on `creatorId` and `publishedAt`.

Instagram `image`, `video`, `carousel`, and `reel` are stored as returned. An unrecognized Instagram type stays `unsupported`. A YouTube item is stored as `video`. Its Shorts classification stays `unsupported` even when the duration is 36 seconds.

## 4. Files created and modified

Created:

- `models/UgcContent.js`
- `models/UgcContentAssociation.js`
- `models/UgcAccountMetricSnapshot.js`
- `models/UgcContentMetricSnapshot.js`
- `services/ugc/persistence/schema.js`
- `services/ugc/persistence/validate.js`
- `services/ugc/persistence/ingest.js`
- `scripts/ensureUgcContentIndexes.js`
- `test/ugcContentPersistence.test.js`
- `docs/ugc/PHASE_02A_CONTENT_AND_METRIC_PERSISTENCE.md`

Modified:

- `services/ugc/validation/indexes.js`, so the required index list includes the ten content and snapshot indexes
- `services/ugc/validation/runner.js`, so disposable dry-run preparation creates those indexes
- `docs/ugc/UGC_INDEX_RUNBOOK.md`
- `test/ugcLiveValidation.test.js`, to expect the new index names in the dry run

Not modified: provider adapters, the execution engine, budget settlement code, routes, `server.js`, `.env`, feature flags, cron configuration, and frontend files.

## 5. Content identity and deduplication

Identity is `{ platform, platformContentId }`, with unique index `ugc_content_platform_id`.

A second ingest of the same id updates observation bounds and fills a missing text field only from a known value. It does not insert another content row. Two parallel calls for one execution also leave one content row and one snapshot. The same content id can be linked to more than one tracked account. An observation whose owner id differs from the stored owner is rejected with `identity_conflict` and does not change the stored owner.

## 6. Account metric snapshot design

`persistAccountMetrics` requires an active verified account and a succeeded profile operation: `instagram_profile`, `youtube_channel`, or `youtube_metadata`. The profile id must equal the verified account id. A mismatch returns `identity_mismatch` and writes nothing.

Each snapshot stores followers, following, subscribers, content count, and total views, plus display name, handle, biography or description, visibility, and verification badge. Every field has an availability. Unique index `ugc_account_snapshots_execution` is `{ sourceExecutionId, accountId }`. A new execution appends a snapshot. Replaying the same execution returns the original snapshot. The creator account document is not updated, so a sparse later observation cannot erase the verified id or an earlier count.

## 7. Content metric snapshot design

Each content snapshot stores likes, comments, views, plays, saves, shares, and reposts with availability `present`, `zero`, `missing`, `hidden`, or `unsupported`. Unique index `ugc_content_snapshots_execution` is `{ sourceExecutionId, contentId }`. History is `{ contentId, observedAt }` descending.

A comment count of 0 is stored as `zero`. An omitted like count stays `missing`. A hidden subscriber count stays `hidden` and null. Saves, shares, and reposts are `unsupported` until a normalized field supplies them. Views are not copied from likes or plays. A later view count of 2,500 is stored after an earlier 2,540; the earlier snapshot is not corrected. The large channel view count 41,486,344,812 is stored as that integer.

## 8. Collaborator ownership handling

The association relationship comes from the content owner id and the tracked account id:

| Owner id | Relationship | `collaboratorOwned` |
| --- | --- | --- |
| Equal to the tracked account | `owned` | false |
| Present and different | `collaborator` | true |
| Absent | `appeared` | false |

An owner id on the tracked account's own post does not make that post collaborator-owned. A collaborator post keeps owner id `999` in the tested fixture when the tracked account is `44314487500`. A second tracked account can associate to that same content row only as a collaborator. Neither association becomes an independent owner.

## 9. Metric availability handling

The validator accepts only the five availability values. `present` requires a safe positive integer for counts, or a non-empty string for text. `zero` requires the number 0. `missing`, `hidden`, and `unsupported` must have a null value. A field marked derived, copied, or inferred is rejected as `fabricated_metric`.

Canonical text moves forward only. A newer missing caption does not clear a stored caption. An older observation can move `firstDiscoveredAt` earlier and add its own snapshot, but it does not replace a newer caption. Public permalinks are kept only for `instagram.com`, `youtube.com`, and `youtu.be`. Query parameters are removed except YouTube `v`. Signed or unrelated URLs are not stored.

## 10. Idempotency and crash recovery

The snapshot unique keys are the replay boundary. `persistContentItem` writes the content row, then the association, then the snapshot. A test interrupt after the content row leaves no association and no snapshot. Calling the same function again creates those missing rows and still leaves one content row.

Ingestion does not read `actualUsd`, `chargeState`, or the budget ledger. A succeeded execution can be persisted before a charge is final. Phase 1F.2 showed an early `usageTotalUsd` that was lower than the settled run total. `reviseSettledCharge` remains the audited correction: it updates one settled execution only when `actualUsd` still equals the previous amount, then adds the difference to that budget day. A second call with the old previous amount returns `charge_mismatch` and does not add the difference again. Replaying persistence after that revision returns the existing snapshot. The disposable charge test left a separate unsettled execution at `actualUsd: null` and left its $0.50 reservation in place.

The closed retry authorization was not read or written.

## 11. Database indexes

`scripts/ensureUgcContentIndexes.js` follows the existing local-only rule. It refuses a remote URI, does not drop indexes, and does not call `syncIndexes()`. The names, keys, and constraints are listed in `docs/ugc/UGC_INDEX_RUNBOOK.md`.

The ten indexes were applied to `mongodb://127.0.0.1:27018/ugc_validation` only. They were not applied to Atlas. After that apply, the Instagram budget day still had reserved $0.50, settled $0.003233, and the original unsettled executions `6b0d9c7f6485dc04190f76d1` and `6b0d9c7f6485dc04190f76d5` still had `actualUsd: null`. No content rows were backfilled from the live executions. The validated samples were used only as sanitized fixtures in disposable tests.

## 12. Tests executed and results

Disposable MongoDB and mocked normalized results only. No provider request was made.

| Suite | Result |
| --- | --- |
| `test/ugcContentPersistence.test.js` | 11 passed |
| `test/ugcProviders.test.js` | 9 passed |
| `test/ugcDurableExecution.test.js` | 23 passed |
| `test/ugcLiveValidation.test.js` | 4 passed |
| `test/ugcIdentityReconcile.test.js` | 4 passed |
| `test/ugcCreatorManagement.test.js` | 9 passed |
| `test/ugcProfileUrl.test.js` | 3 passed |
| `test/ugcAdminFoundation.test.js` | 6 passed |

The new tests cover Instagram and YouTube persistence, profile and content snapshots, replay, concurrent ingestion, a decreasing metric, zero versus missing, a hidden subscriber count, unsupported Shorts classification, collaborator associations, identity conflicts, interrupted persistence, a large view count, observation timestamps, and a charge revision that does not duplicate a snapshot. `npm test` was not run because it loads the application `.env`.

## 13. Existing application impact

Live provider factories still refuse to run. `UGC_ENABLED` was not changed. No cron, route, or admin execution endpoint was added. The dry-run index helper now creates the content indexes on its disposable database. A future live validation command will require these indexes before it submits work. On the local validation database, that requirement is already met.

## 14. Actual API expenditure

**$0.** No external API was called. Additional out-of-pocket expenditure is ₹0.

## 15. Outstanding blockers

- Persistence is not yet called by the execution engine, so succeeded live executions are not automatically copied into these collections.
- The local validation database has the indexes and no backfilled content history. This phase did not invent that history.
- Saves, shares, and reposts remain unsupported in the current normalized contract.
- YouTube Shorts remain unsupported. Duration is stored and is not used as a classification.
- Growth, engagement, posting frequency, and genre classification are not calculated.
- The original $0.50 Instagram reservation is still unresolved.
- Phase 0E remains blocked.

## 16. Recommended next phase

Stop here. Do not start Phase 2B without a separate owner approval.

A later phase can call `persistNormalizedResult` for succeeded executions that already exist, using their stored normalized results and without a new provider submission. Analytics calculations should wait until those observations have been stored. That later phase should still leave the unresolved $0.50 reserved and should not buy credits or call Gemini.
