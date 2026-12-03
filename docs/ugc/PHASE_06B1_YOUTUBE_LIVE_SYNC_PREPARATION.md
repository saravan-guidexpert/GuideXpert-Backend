# Phase 6B.1 — Controlled YouTube operational synchronization preparation

Updated: 2 December 2026.

Local verdict: **PASS**. One authorized live validation completed on 2 December 2026. All three YouTube reads returned HTTP 200, and the channel, uploads playlist, and five video ids matched. Nothing was written to MongoDB. Production synchronization stayed disabled. Additional expenditure is ₹0.

This phase does not repeat Phase 6A and does not authorize live synchronization.

## 1. Phase verdict

The YouTube account path can be rehearsed with a fixture transport. A verified channel result stores its uploads playlist on the synchronization policy, and a later content-only refresh uses that stored id without calling `channels.list` again. Content-only work before that id exists makes no provider call.

The owner verified Cloud Console for project `guidexpert-ugc` on 2 December 2026. The later authorized command ran once, and its result is in section 12.

## 2. What was missing

Phase 6A proved Instagram onboarding and left YouTube content-only dependent on a playlist stored by a prior channel result. `authorizePolicy` did not persist `uploadsPlaylistId`, so a known playlist could not be carried onto the policy except by the synchronization runner after a successful channel execution.

There was no one-shot preparation script, no project-quota gate for a future YouTube call, and no dry-run report. Phase 6B.1-R then added the header transport and the durable execution guard. The fixture tests from the first preparation pass were not rewritten.

## 3. Files

Created:

- `scripts/ugcYouTubeOperationalSync.js`
- `test/ugcYouTubeOperationalSync.test.js`
- `docs/ugc/PHASE_06B1_YOUTUBE_LIVE_SYNC_PREPARATION.md`

Modified:

- `services/ugc/sync/policy.js` now stores an uploads playlist id only when it matches `UU` plus 22 playlist characters. A later policy update that omits the field leaves the stored id in place. An invalid value is not stored.

`vercel.json`, `.env`, the Gemini lock, and the validation database were not modified.

## 4. End-to-end fixture result

`test/ugcYouTubeOperationalSync.test.js` uses a disposable memory database and a fake YouTube transport.

1. A creator and `https://www.youtube.com/@adityamusic` are registered.
2. Fixture verification stores channel id `UCNApqoVYJbYSrni4YsbXzyQ`.
3. A content-only collection before any playlist returns `playlist_unavailable` and makes zero transport calls.
4. A full fixture collection completes. The playlist call uses `UUNApqoVYJbYSrni4YsbXzyQ` and `maxResults` 5. The policy stores that same playlist id from the channel result.
5. The video snapshot keeps duration 37 seconds and `shortsClassification.availability` `unsupported`.
6. The account snapshot keeps the fixture subscriber count `37100000`.
7. A second content-only refresh completes, reuses the stored playlist, and does not call `channels.list` again.
8. No request path contains `/search`.

The existing synchronization suite also passed, including the prior YouTube metadata and unknown-charge cases.

## 5. Uploads playlist identity propagation

Two paths now carry the playlist:

- After a successful channel execution, the synchronization runner stores `execution.result.profile.uploadsPlaylistId` on `UgcSyncPolicy`. A content-only operation reads that field and sends it as `playlistId`.
- `authorizePolicy` persists a playlist id supplied by a trusted server-side caller when the value has the uploads-playlist shape. It does not accept an arbitrary browser string through an HTTP route. Phase 6A execution routes remain refused.

The one-shot live path, when it is eventually approved, calls `channels.list` by the stored channel id first. If the returned id or uploads playlist differs from `UCNApqoVYJbYSrni4YsbXzyQ` and `UUNApqoVYJbYSrni4YsbXzyQ`, it stops before `playlistItems.list`. A fixture proved that stop: only `/youtube/v3/channels` was requested.

## 6. YouTube API key project verification

The owner read Google Cloud Console on 2 December 2026. This phase did not repeat that check and did not modify `.env`. The key was not printed.

| Check | Result |
| --- | --- |
| Project name | `GuideXpert-UGC` |
| Project ID | `guidexpert-ugc` |
| YouTube Data API v3 | Enabled |
| Daily shared quota | 10,000 units |
| Displayed usage at verification | 0 units |
| API key suffix | `n9Vo`, matched to Cloud Console |
| Project billing | Disabled |
| Expected expenditure | ₹0 |
| Process attestation `UGC_YOUTUBE_PROJECT_QUOTA_VERIFIED` | Absent during the dry-run. It is supplied only on the live command line |

The process attestation is the owner's statement that this evidence still applies. It is not a new quota measurement.

## 7. Policy compliance review

The dry-run policy review passed for the current environment.

| Rule | Preparation result |
| --- | --- |
| `search.list` | Not in the plan |
| Allowed methods | `channels.list`, `playlistItems.list`, `videos.list` |
| Page size | 5 playlist items, one videos batch |
| Comments, captions, file details, media download | Not requested |
| Shorts inference | Explicitly false |
| Derived analytics flag | `false` |
| Extended history flag | `false` |
| Live synchronization flag | `false` |
| 30-day statistics retention | Still an owner decision before broader storage. This one-shot writes no database |
| Quota accounting | 3 documented shared units. Dollar estimate $0. The owner-verified project pool is 10,000 units, with 0 displayed at verification |

## 8. One-shot dry-run

Command that was run:

```bash
node scripts/ugcYouTubeOperationalSync.js
```

Result:

- `ok`: true
- `mode`: `dry-run`
- `executed`: false
- `project.projectId`: `guidexpert-ugc`
- `project.dailySharedQuota`: 10000
- `project.displayedUsageUnits`: 0
- `project.billing`: `disabled`
- `project.quotaAttestation`: `absent`
- `plan.documentedSharedUnits`: 3
- `liveExecution`: `not_started`
- The API key did not appear in the output
- No network client was invoked
- `.ugc-validation/youtube-operational-sync-6b1.json` was not created

Phase 6B.1-R re-ran the dry-run after the transport and lock were added. The same result held: `ok: true`, `executed: false`, and the execution lock was still absent. The Gemini lock remained `stopped`.

Offline tests: `node --test test/ugcYouTubeOperationalSync.test.js test/ugcSynchronization.test.js` passed 23 of 23. The mocked transport covered the three-request success, header authentication, wrong key suffix, missing approval, missing quota attestation, duplicate and concurrent locks, channel and playlist mismatches, an empty uploads page, more than five video ids, HTTP 403, HTTP 429, timeout with no retry, the three-request ceiling, credential redaction, no database writes, and the disabled production adapter.

## 9. Exact live execution command

The owner authorized this command once. It was run once from `GuideXpert-Backend-ugc` and it succeeded. It must not be run again. The execution lock now refuses a duplicate.

```bash
UGC_YOUTUBE_PROJECT_QUOTA_VERIFIED=true node scripts/ugcYouTubeOperationalSync.js --execute --approve phase-6b1-youtube-one-channel-latest-5
```

The command also requires the existing `YOUTUBE_API_KEY` suffix `n9Vo`, `UGC_LIVE_SYNC_ENABLED=false`, and no file at `.ugc-validation/youtube-operational-sync-6b1.json`. It does not change `.env`.

What that command is allowed to do:

- Claim the execution lock with an exclusive create before the first request.
- `channels.list` with `part=snippet,statistics,contentDetails` and `id=UCNApqoVYJbYSrni4YsbXzyQ`.
- Stop unless that response is one item for channel `UCNApqoVYJbYSrni4YsbXzyQ` with uploads playlist `UUNApqoVYJbYSrni4YsbXzyQ`.
- One `playlistItems.list` page with `maxResults=5`, and stop if it is empty or contains more than five videos.
- One `videos.list` request for those ids.
- Send the API key only in the `X-Goog-Api-Key` header.
- Record attempted requests separately from confirmed responses, and report potentially consumed units separately from confirmed units.
- Write nothing to MongoDB.
- Leave the lock in place after success, failure, or an ambiguous timeout, and never repeat a request automatically.

`UGC_LIVE_SYNC_ENABLED` must stay `false`. The production `createLiveYouTubeAdapter` path still throws `provider_execution_disabled`.

## 10. Remaining blockers

- This one-shot is closed. The lock status is `completed`, and a second execution is refused.
- The Instagram $0.50 reservation from Phase 6A remains unresolved and is outside this YouTube test.
- Derived YouTube analytics and extended history stay disabled. The 30-day statistics rule is not a retention job.
- Platform live synchronization remains disabled. This result is not a database synchronization or a production launch.
- Google Cloud Console was not read again after the run, so the exact remaining shared quota is not confirmed here.
- Phase 4B.2 and Phase 5B were not started.

## 11. Phase 6B.1-R readiness

The one-shot HTTP transport is implemented inside `scripts/ugcYouTubeOperationalSync.js`. It allows only GET requests to the three official Data API paths, uses a 20-second deadline, does not retry, does not follow a page token, and sanitizes errors before they reach the lock or the report. The general production YouTube adapter was not wired.

The durable guard is `.ugc-validation/youtube-operational-sync-6b1.json`. It is claimed with an exclusive file create before the first network request. Tests proved that a second caller is refused while the claim is open and after the claim has finished, and that the file is not deleted. The live run left that file in place.

Owner evidence recorded from the 2 December 2026 console check: project `GuideXpert-UGC` / `guidexpert-ugc`, Data API enabled, 10,000 shared units, 0 units displayed, key suffix `n9Vo`, billing disabled. That evidence still matched the approved configuration at execution. Billing was not re-read from Cloud Console after the calls.

The separate execution approval was given for this one validation and was used. It does not authorize another request.

## 12. Authorized live validation

Pre-execution checks passed before the command: owner evidence still matched, the key suffix was `n9Vo`, `UGC_LIVE_SYNC_ENABLED` was `false`, derived analytics and extended history were `false`, the production adapter threw `provider_execution_disabled`, the YouTube lock was absent, and the Gemini lock was `stopped`. The quota attestation was supplied only on the command line.

The run completed at observation time `2026-12-02T15:25:25.639Z`.

| Request | HTTP | Latency | Items |
| --- | --- | --- | --- |
| `channels.list` | 200 | 205 ms | 1 |
| `playlistItems.list` | 200 | 401 ms | 5 |
| `videos.list` | 200 | 138 ms | 5 |

Channel identity verified. The response returned channel `UCNApqoVYJbYSrni4YsbXzyQ`, handle `@adityamusic`, title `Aditya Music`, and uploads playlist `UUNApqoVYJbYSrni4YsbXzyQ`. Channel normalization status: `normalized`.

The provider returned subscriber count `37100000` with `hiddenSubscriberCount` false. That figure is not an exact audience measurement. Total channel views were `41516616755`. The published video count was `34042`. Both of those statistics were present.

The five playlist ids matched the five video ids, in the same selection: `pbkCfyjyXEE`, `QBb1uOGI4tQ`, `j7RxFHg209c`, `qbh7gx487bo`, `byb9zhpeyUQ`.

| Video | Published | Duration | Views | Likes | Comments |
| --- | --- | --- | --- | --- | --- |
| `pbkCfyjyXEE` | `2026-12-02T14:45:29.000Z` | 23 seconds | 1076 | 6 | 0, availability `zero` |
| `QBb1uOGI4tQ` | `2026-12-02T13:45:36.000Z` | 59 seconds | 12947 | 297 | 0, availability `zero` |
| `j7RxFHg209c` | `2026-12-02T13:30:17.000Z` | 220 seconds | 2686 | 211 | 4, availability `present` |
| `qbh7gx487bo` | `2026-12-02T12:45:07.000Z` | 34 seconds | 1990 | 23 | 0, availability `zero` |
| `byb9zhpeyUQ` | `2026-12-02T10:52:57.000Z` | 42 seconds | 2054 | 14 | 0, availability `zero` |

Views and likes were present on every video. Each video normalized. Shorts classification stayed `unsupported`. Titles that contain the word Shorts were not used to classify a video, and duration was not used for that purpose. The duration values are the parsed ISO 8601 lengths.

Three requests were attempted, three HTTP responses were confirmed, and three operations succeeded. None failed. Confirmed quota is 3 shared units, and potentially consumed quota is 3 shared units. The authorized ceiling was 3 requests and 3 units, and it was respected. The lock status is `completed`. Duplicate protection remains active. The lock does not contain the API key or the raw provider bodies.

Expected expenditure remains ₹0. The available billing evidence is the same-day owner verification that project billing is disabled. This run did not retrieve a new billing document and does not state the remaining Cloud Console quota.

The validation database counts were the same before and after: 2 creators, 2 accounts, 2 account snapshots, 10 content items, 10 associations, 10 content snapshots, 3 ingestions, 0 synchronizations, and 5 provider executions. The Instagram budget day remains reserved $0.50 and settled $0.003233. Its retry authorization remains closed, with prior exposure $0.50. The stored YouTube budget day already had `consumedQuota` 3 before this run and was not changed. The Gemini lock remains `stopped`, with reservation $0.025821, remainder $0.974179, and `actualBilledUsd` null.

`.env` was not modified. No feature flag, cron, Apify, Instagram, Gemini, media download, or deployment was changed. Ingestion was `not_performed`.
