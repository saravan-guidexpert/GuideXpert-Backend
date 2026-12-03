# Phase 0D — YouTube Data API feasibility

Status: **CONDITIONAL PASS** for one approved channel. The sample is not the planned 300-channel workload, and Shorts classification is not solved.

Verification date: 30 November 2026.

No production code, database, cron, frontend, or deployment was changed. No video was downloaded. No comment body was requested or stored. The API key is not written in this report. `search.list` was not called.

## 1. Executive summary

`channels.list` resolved `https://www.youtube.com/@adityamusic` to channel `UCNApqoVYJbYSrni4YsbXzyQ` without a search call. The uploads playlist then supplied five recent public videos, and one batched `videos.list` call returned their statistics.

The three calls used 3 documented shared quota units. Project-console quota was not read, so the remaining balance is unverified. The subscriber count is a three-significant-figure value, which matches the API's published rounding rule. It is not an exact count. The API returned no Shorts flag. Four of the five videos are under 60 seconds, and they were not classified as Shorts.

## 2. Environment readiness

| Check | Result |
| --- | --- |
| Workspace | `/Users/venkatesh/Guidexpert/GuideXpert-Backend-ugc` on `feat/ugc-intelligence-platform` |
| `YOUTUBE_API_KEY` | Set in the gitignored `.env`. `.gitignore` line 20 is `.env*` |
| UGC activation flags | All false, including `UGC_ENABLED`, `UGC_LIVE_SYNC_ENABLED`, `UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED`, `UGC_EXTENDED_HISTORY_ENABLED`, and `UGC_COMMENT_COLLECTION_ENABLED` |
| Production database | Not used |
| API enabled | The key authenticated and `channels.list` returned a channel. That shows the Data API is enabled for this key. Cloud Console restrictions and remaining quota were not opened |

Official pages read for this phase:

- Quota: <https://developers.google.com/youtube/v3/determine_quota_cost>
- `channels.list`: <https://developers.google.com/youtube/v3/docs/channels/list>
- Channel resource: <https://developers.google.com/youtube/v3/docs/channels>
- `playlistItems.list` and `videos.list`: current reference pages
- Developer Policies: <https://developers.google.com/youtube/terms/developer-policies>

`channels.list`, `playlistItems.list`, and `videos.list` are documented at 1 shared unit per call. `search.list` is a separate bucket: 100 calls per day, 1 unit per call. The published default for other methods is 10,000 units per day, resetting at midnight Pacific Time. The quota page says invalid requests also cost at least one unit. Those are documented costs. They are not this project's measured remaining quota.

## 3. Approval status

The owner approved, on 30 November 2026:

- 100 shared quota units, at most 2 search calls, one public channel, five videos, and no paid services.
- Collection of that channel's public information and public video statistics.
- No comment bodies, no video downloads, and no private content.

Approved URL: `https://www.youtube.com/@adityamusic`.

## 4. Live channel retrieval

Request: `channels.list` with `part=snippet,statistics,contentDetails,status` and `forHandle=@adityamusic`.

| Item | Measured |
| --- | --- |
| HTTP result | 200, 1 item |
| Latency | 224.1 ms |
| Channel id | `UCNApqoVYJbYSrni4YsbXzyQ` |
| Title | Aditya Music |
| Handle | `snippet.customUrl` = `@adityamusic` |
| Description | Present, 448 characters |
| Thumbnails | `default`, `medium`, `high` |
| Created | `snippet.publishedAt` = `2008-05-01T05:03:30Z` |
| Country | `IN` |
| Subscriber count | `37100000` |
| Hidden subscriber count | `false` |
| Channel view count | `41486344812` |
| Video count | `34002` |
| Uploads playlist | `UUNApqoVYJbYSrni4YsbXzyQ` |
| Privacy | `public` |

The channel resource says `statistics.subscriberCount` is rounded down to three significant figures. `37100000` has three significant figures. It is the API value, not a precise subscriber total, and it was not compared with the public channel page. A fetch of `https://www.youtube.com/@adityamusic` returned the channel name and no subscriber or view figures.

`statistics.viewCount` was returned in full precision as a numeric string and parsed without rounding. `hiddenSubscriberCount` was false, so the subscriber field was kept. A hidden count would have been stored as null rather than zero.

## 5. Live video retrieval

`playlistItems.list` used the uploads playlist, `part=snippet,contentDetails`, and `maxResults=5`. Latency 407.7 ms. It returned five items and a `nextPageToken`, so the playlist continues past this page. `pageInfo.totalResults` was 20000. `statistics.videoCount` was 34002. Those fields do not match. The playlist page total is not the channel video count.

`videos.list` used the five ids in one request, `part=snippet,contentDetails,statistics,status`. Latency 247.6 ms. All five ids came back, all with `snippet.channelId` equal to the resolved channel, and all `privacyStatus=public` and `uploadStatus=processed`. Playlist `videoPublishedAt` matched `snippet.publishedAt` on each row.

| Video id | Published | Duration | Views | Likes | Comment count | Tags |
| --- | --- | --- | --- | --- | --- | --- |
| `mgYU5gI2488` | `2026-11-30T11:00:40Z` | `PT37S` (37 s) | 568 | 9 | 0 | absent |
| `nSU3ez_wD-g` | `2026-11-30T10:03:29Z` | `PT48S` (48 s) | 3917 | 86 | 0 | absent |
| `-VW7HRoGFIk` | `2026-11-30T08:57:17Z` | `PT27S` (27 s) | 1047 | 10 | 0 | absent |
| `zDpXeBlp2Xo` | `2026-11-30T08:16:27Z` | `PT26M53S` (1613 s) | 3168 | 36 | 3 | 23 tags |
| `u7aha1glWNc` | `2026-11-30T07:00:11Z` | `PT57S` (57 s) | 906 | 16 | 0 | absent |

Comment count `0` was returned by the API. It was not substituted for a missing field. `statistics.likeCount` was present on every row. `statistics.dislikeCount` was absent. The video resource says that property is private unless the owner authorizes the request. `favoriteCount` was also present and was not mapped. `snippet.liveBroadcastContent` was `none` on every row. Category id was `10` on every row. Descriptions and thumbnails were present. No comment text was in the response.

## 6. Field availability matrix

| Field | Result on this sample | Source |
| --- | --- | --- |
| Channel id | Present | `id` |
| Title | Present | `snippet.title` |
| Handle | Present | `snippet.customUrl` |
| Description | Present | `snippet.description` |
| Profile thumbnails | Present | `snippet.thumbnails` |
| Channel creation date | Present | `snippet.publishedAt` |
| Subscriber count | Present, rounded by the API | `statistics.subscriberCount` |
| Hidden subscriber flag | Present, false | `statistics.hiddenSubscriberCount` |
| Channel view count | Present | `statistics.viewCount` |
| Public video count | Present on the channel. The playlist page total differed | `statistics.videoCount` |
| Country | Present | `snippet.country` |
| Uploads playlist id | Present | `contentDetails.relatedPlaylists.uploads` |
| Video id | Present | `id` |
| Video channel id | Present and matched | `snippet.channelId` |
| Video title and description | Present | `snippet` |
| Publishing timestamp | Present | `snippet.publishedAt` |
| Video thumbnails | Present | `snippet.thumbnails` |
| Duration | Present as ISO 8601 | `contentDetails.duration` |
| Category id | Present | `snippet.categoryId` |
| Tags | Present on 1 of 5. Absent on 4, left missing, not an empty list invented here | `snippet.tags` |
| View, like, and comment counts | Present, including a returned comment count of 0 | `statistics` |
| Live status | Present, `none` | `snippet.liveBroadcastContent` |
| Availability | Present, public and processed | `status.privacyStatus`, `status.uploadStatus` |
| Shorts flag | Unsupported | No field in the returned parts |

## 7. Shorts identification

The returned video resource has no Shorts classification field. `contentDetails.dimension` was `2d` for every video. That field means 2D rather than 3D. It is not an aspect ratio. `fileDetails`, which can carry dimensions, is documented as owner-only and was not requested.

Four videos are shorter than 60 seconds, and some titles contain the text `#Shorts`. Duration and a title hashtag are not a Shorts classification. The normalizer records `shorts.availability` as `unsupported` and `inferred` as false. No `/shorts/` URL was constructed.

## 8. Reliability and normalization tests

Command:

```bash
node --test feasibility/youtube/normalize.test.js
```

10 passed, 0 failed.

The fixtures cover a public channel, a public video, a hidden subscriber count, missing likes, a null comment count, an invalid timestamp, ISO 8601 durations, duplicate ids, invalid and unsupported channel URLs, a private video, a deleted video, a counter above `Number.MAX_SAFE_INTEGER`, and mocked invalid-key, API-disabled, quota, rate-limit, and temporary errors. Those provider failures were not generated with live calls. A short duration stays unclassified.

The live channel and five videos were passed through the same normalizer. Subscriber count, view counts, durations, and timestamps parsed as shown above. The channel view count `41486344812` stayed inside a safe integer. Comment count `0` stayed present.

## 9. API quota accounting

| Call | Endpoint | Items | Latency | Documented cost |
| --- | --- | --- | --- | --- |
| 1 | `channels.list` | 1 channel | 224.1 ms | 1 shared unit |
| 2 | `playlistItems.list` | 5 playlist items | 407.7 ms | 1 shared unit |
| 3 | `videos.list` | 5 videos | 247.6 ms | 1 shared unit |
| — | `search.list` | not called | — | 0 search-bucket calls |

Documented total: 3 shared units. Search calls: 0. Money spent: $0.

The Cloud Console quota counter was not read. Actual project consumption and remaining quota are **unverified**. The successful responses show that these three calls were accepted.

## 10. Workload projections

Projections use the documented 1-unit costs and assume one `channels.list`, one uploads page, and `videos.list` batches of 50 ids. They assume five new videos per channel per day. They are not measured project usage. The published default shared pool is 10,000 units per day. This project's allocation was not confirmed.

| Channels | Documented units per daily pass | Against the published 10,000-unit default |
| --- | --- | --- |
| 10 | 21 | Inside the published default |
| 50 | 105 | Inside the published default |
| 150 | 315 | Inside the published default |
| 300 | 630 | Inside the published default. This is the V4.0 planning size |
| 600 | 1,260 | Inside the published default. This is a stress figure, not the plan |

A retry still costs quota. No retry layer was built. Leaving headroom matters once the real project quota is known.

This channel's `videoCount` is 34002. Reading that whole uploads list at 50 items per page would be about 681 `playlistItems.list` calls for one channel, before video-detail calls. Daily monitoring should stay on the first page. Full-history paging does not fit a 300-channel day inside the published default.

`search.list` is unnecessary for a known channel URL.

## 11. Data-use restrictions

Developer Policies section III.E.4, as fetched on 30 November 2026:

- Statistics retrieved without the creator's authorization, including a channel subscriber count, must not be stored for more than 30 days.
- Other non-authorized API data must be deleted or refreshed within 30 days.
- API clients must not replace API data with independently calculated data, and must not create derived metrics from API data, unless YouTube has accepted the separate audited program in section L.
- YouTube attribution has to stay attached to YouTube content when it is displayed.
- Users' YouTube passwords must not be collected. This test used an API key only.

No engagement score, ranking, or historical series was calculated. `UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED` and `UGC_EXTENDED_HISTORY_ENABLED` stay false. Sending these videos to Gemini for classification would be a further use and was not done. Comment bodies were not collected. Public availability does not remove the 30-day statistics rule.

## 12. Outstanding blockers

1. Read the Cloud Console quota for this key and confirm the shared daily limit. The published 10,000-unit default is not proof of this project's limit.
2. Decide the 30-day refresh or deletion rule before any statistic is stored in MongoDB.
3. Do not treat `37100000` as an exact subscriber count.
4. Do not use playlist `pageInfo.totalResults` as the channel video count. On this channel it was 20000 while `statistics.videoCount` was 34002.
5. Shorts classification still needs a method YouTube documents. Duration is not that method.
6. A wider channel sample is still required before treating 300 channels as measured.

## 13. Verdict

**CONDITIONAL PASS**

The key authenticated. The handle resolved through `channels.list`. Stable channel and video ids were returned. Five recent uploads were loaded without `search.list`. Statistics, duration, and timestamps were present, with the rounding and playlist-total limitations above. Missing-metric handling passed in the synthetic suite. Three shared units were accounted for at the documented cost. Shorts remain unclassified. No production system was changed.

Phase 0E does not start from this result. Gemini classification of YouTube content is a separate approval.
