# YouTube API data inventory

Updated: 2 December 2026.

This inventory names locations and field classes. It does not copy provider statistics from the live reads.

Policy basis: non-authorized YouTube API data, including identifiers returned by the API, is stored only as needed and for no longer than 30 calendar days unless YouTube has accepted an applicable amendment. No such acceptance is recorded. Extended retention stays off. An operator-typed creator name is not YouTube API data.

## Classes

1. User-supplied information. An operator entered it. Example: creator display name.
2. YouTube provider metadata. Titles, descriptions, handles, URLs, publication times, durations, and API identifiers such as a channel id or video id.
3. YouTube provider statistics. Subscriber, view, like, comment, and video counts returned by the API.
4. Derived analytics. Averages, ratios, growth, rankings, and other calculations. Withheld on operational YouTube responses.
5. Operational metadata. Internal Mongo ids, request keys, quota counters, execution status, and audit counts.
6. Synthetic fixtures. Values created for tests. They are not the live observations.

Channel ids and video ids are class 2. They are not treated as exempt from the 30-day rule.

## Database

| Location | Fields | Class | Retrieval clock | Deadline | Refresh | Deletion | Operational access | Gap |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `ugc_creators` | `displayName`, organization, notes | 1 | None. Not API data | Not a YouTube retention clock | Operator edit | Creator archive | Creator APIs | None for YouTube API data |
| `ugc_creator_accounts` | `platformAccountId`, `handle`, `canonicalProfileUrl`, `normalizedAccountKey` on verified YouTube rows | 2 | Newest YouTube account snapshot `observedAt`. Missing clock is undated | 30 days from that timestamp, or withheld immediately when undated | A later succeeded execution inserts a new snapshot. It does not rewrite the old snapshot time | Cleanup redacts dated expired YouTube rows to an internal token. Undated rows are withheld from responses and are not auto-deleted | Creator, operations, and analytics responses hide expired or undated YouTube identity | Undated verified identities remain stored until a clock exists or an owner approves a redaction |
| `ugc_content` | Video id, title, caption, description, permalink, publication time, duration, owner channel id | 2 | `lastObservedAt` and `firstDiscoveredAt` | 30 days. A newer observation may move `lastObservedAt` forward for the current row. It does not move an older snapshot | Ingest of a newer execution | Cleanup deletes expired YouTube content and its associations | Library and content detail omit expired rows | Current-row metadata is refreshed by a newer observation. Historical titles are not kept on the content row |
| `ugc_content_associations` | Account link, relationship, publication time | 5, plus publication time as class 2 | Association observation time | Removed with the content batch | Ingest | Cleanup deletes links for deleted YouTube content | Used to build reports | None beyond the content deadline |
| `ugc_account_metric_snapshots` | Counts, names, handles | 2 and 3 | `observedAt`. Required. Invalid or missing is treated as expired | 30 days. Statistics do not get 36 months | New snapshot per source execution. Replay of the same execution does not insert another row or change `observedAt` | Cleanup deletes expired YouTube snapshots. Reads do not change the timestamp | Analytics and overview skip expired YouTube snapshots | No TTL index. Cleanup is not scheduled |
| `ugc_content_metric_snapshots` | Views, likes, comments, plays | 3 | `observedAt` | 30 days | New snapshot per execution and content | Cleanup deletes expired YouTube rows | Content history is withheld as a derived series on operational YouTube detail even when the raw snapshot is inside the window | Historical raw series are not shown operationally |
| `ugc_provider_executions` | Operation, status, quota units, idempotency key | 5. Request bodies may contain a profile URL | Execution time, not a separate retention field | URLs inside `request` are class 2 and are not on an independent deletion job | Not refreshed by a read | Not deleted by the retention batch in this phase | Admin execution records | Request payloads that embed a channel URL can outlive 30 days. Listed as a remaining gap |
| `ugc_ingestions` | Progress and execution ids | 5 | Ingestion time | Not provider payloads by themselves | Ingest | Not in the YouTube batch | Internal | None identified for statistics |
| `ugc_synchronizations` | Status, scope, error code | 5 | None stored today | The validation database has no rows | Not enabled | Not applicable | Operations history | Live sync remains disabled |
| `ugc_content_classifications` | Video id plus model output | 2 and 4 if a future run stores API text | `classifiedAt` | Would follow the source content deadline | Classification is disabled | Cleanup deletes YouTube classification rows for content it deletes | Genre page does not run classification | No live classifications are stored |
| `ugc_data_deletion_requests` | Request key, internal ids, status, deadline | 5 | Request time | 7-day processing deadline is recorded. Processing does not delete while subject verification is unresolved | Duplicate key returns the existing request | Does not call YouTube | Admin deletion page | Channel-owner identity is unresolved |
| `ugc_retention_runs` | Status, counts, ids in the summary only when a run exists | 5 | Run time | Not provider payloads | Created only when cleanup executes | Not a provider store | Compliance status | No production run is recorded |

There is no analytics cache collection and no comparison cache collection. Reports are computed on read.

## Outside MongoDB

| Location | Class | Tracked in Git | Deadline | Action this phase |
| --- | --- | --- | --- | --- |
| `.ugc-validation/youtube-operational-sync-6b1.json` | 3 and 2 inside `observation`. Status and quota counters are class 5 | No. `.ugc-validation/` is gitignored | `2027-01-01T15:25:25.639Z` from the stored retrieval time | Not modified |
| `docs/ugc/PHASE_00D_YOUTUBE_FEASIBILITY.md` | 2 and 3 | Yes. The file is tracked, so Git history contains that copy | 30 December 2026. The report has a calendar date and no single stored retrieval timestamp | Not modified. Do not rewrite history in this phase |
| `docs/ugc/PHASE_01F_LIVE_PROVIDER_VALIDATION.md` | 2 and 3 | Yes, tracked | 30 calendar days after the stored observation times on 30 November 2026, which fall on 30 December 2026 | Not modified |
| `docs/ugc/PHASE_06B1_YOUTUBE_LIVE_SYNC_PREPARATION.md` | 2 and 3 | Untracked | Same deadline as the 2 December lock | Not modified |
| Phase 6B.2 and this inventory | Class names and deadlines, not a new copy of the statistics | Untracked | Not a new provider payload | Written to avoid repeating the statistics |
| Application logs and error logs | Not separately retained by this phase | Unknown | Unknown | No log redaction job was added |
| Browser storage | Workspace sidebar collapse key only. Analytics responses are not written to local storage by the UGC pages | Not in Git | Response data should follow the server deadline | No new client cache |
| Exports | Reports page is a placeholder. No YouTube export file is produced | None | None | No export endpoint returns derived YouTube metrics |
| Backups and CI artifacts | Not inspected outside this repository | Unknown | Same as the source copy | Do not delete backups without owner approval |
| Test fixtures | Class 6 when the test builds the values. A test that reads the lock does not write it | Test files are local | Not live data | Tests use disposable databases |

Deleting a Mongo snapshot does not remove the lock or the tracked phase documents.
