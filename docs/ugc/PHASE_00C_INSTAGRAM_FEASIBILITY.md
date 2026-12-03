# Phase 0C — Instagram collection feasibility

Status: **CONDITIONAL PASS** for one approved profile. Sections 1–14 record the earlier blocked preflight. Section 15 is the measured run. The result does not cover the planned ten-account mix.

Verification date: 30 November 2026.

No production code, cron, database, deployment, or Git push was changed. No creator video was downloaded. No comments, contact fields, or private content were requested. API tokens are not written in this report.

## 1. Executive summary

The two approved Actors publish different field names, different prices, and different rules for views. A local normalizer now keeps those differences explicit and refuses to turn a missing metric into zero. That is preparation only.

On 30 November 2026 the owner approved a `$0.50` / `$0.50` / `$1.00` free-credit cap, confirmed permission for one public profile and five posts, and supplied `https://www.instagram.com/___venkat.__.32/`. Both Actors were then run inside those caps. Measured Actor charges are `$0.019433`. The earlier statements that no Actor had run are historical.

## 2. Environment readiness

Checked without printing secret values.

| Check | Result |
| --- | --- |
| UGC backend worktree | `/Users/venkatesh/Guidexpert/GuideXpert-Backend-ugc` on `feat/ugc-intelligence-platform` at `0ac99d37b05aae1cfdd570da9eac377c53351bff` |
| `GuideXpert-Backend-ugc/.env` | Missing. `.env.example` has none of the UGC names |
| Git exclusion | `.gitignore` line 20 is `.env*`. `git check-ignore` matches `.env` |
| Original checkout `GuideXpert-Backend/.env` | Contains `APIFY_API_TOKEN` (set), both Actor ids, and the safety flags below. This file also holds unrelated GuideXpert credentials. It was not copied into the UGC worktree |

Flags read from the original checkout file:

| Name | Value |
| --- | --- |
| `UGC_INSTAGRAM_PRIMARY_ACTOR` | `instagram-data-api/instagram-scraper` |
| `UGC_INSTAGRAM_FALLBACK_ACTOR` | `apify/instagram-scraper` |
| `UGC_ENABLED` | `false` |
| `UGC_LIVE_SYNC_ENABLED` | `false` |
| `UGC_PROVIDER_FALLBACK_ENABLED` | `false` |
| `UGC_COMMENT_COLLECTION_ENABLED` | `false` |
| `UGC_CLASSIFICATION_ENABLED` | `false` |

`UGC_ENABLED=false` and `UGC_LIVE_SYNC_ENABLED=false` match the decision not to run collection. The token's presence in the original checkout is not approval to spend it.

Actor pages fetched on 30 November 2026:

- Primary: <https://apify.com/instagram-data-api/instagram-scraper>
- Fallback: <https://apify.com/apify/instagram-scraper>

The inputs are not identical. Both accept `directUrls`, `resultsType`, and `resultsLimit`. The primary page also documents `includeViews`, `includeContacts`, `includeNestedComments`, `includeRaw`, `onlyPostsOlderThan`, `minViews`, and `officialFieldNames`. The fallback page says URL mode and search mode must not be mixed. Its documented input list in the fetched schema is `resultsType`, `directUrls`, `resultsLimit`, `onlyPostsNewerThan`, `search`, `searchType`, `searchLimit`, and `addParentData`. The primary page says `addParentData` is accepted and ignored.

Published prices, not invoices:

| Event | Primary, Starter figure on the page | Fallback |
| --- | --- | --- |
| Posts and reels | `$0.28` / 1,000, plus `$0.0005` per run | `$2.70` / 1,000 on Free, `$2.30` on Starter, `$1.90` on Scale, `$1.50` on Business |
| Profiles | `$0.63` / 1,000 on the comparison table | Same per-result price as other rows |
| Private or missing rows | Page says these are free | Not stated the same way |

The account was later read as plan `FREE` with `$4.998478` remaining. Section 2 above is the earlier page scrape. Section 14 is the account read. The FREE-tier list prices there are not measured charges.

## 3. Approval status

| Gate | Status |
| --- | --- |
| Remaining Apify free credit | Read on 30 November 2026. Plan `FREE`, monthly cap `$5`, already used `$0.001522`, remaining `$4.998478`. See section 14 |
| Spend approval | Not recorded. The current proposal, which replaces the earlier `$2` / `$2` / `$1` package, is `$0.50` primary, `$0.50` fallback, and `$1.00` combined, inside the remaining free credit. No paid subscription |
| Organizational and platform permission | Still `REQUIRES APPROVAL` from Phase 0B. No approval record was added |
| Approved Instagram profile URLs | None recorded |
| Confirmation each account is in scope | Not possible without the list |

Live runs were not started.

The first run, after those gates pass, should be one approved profile and two bounded calls, not a 10-account sweep:

1. `resultsType: "details"`, `resultsLimit: 1`, contacts off.
2. `resultsType: "posts"`, `resultsLimit: 5`, comments and contact collection off.

`feasibility/instagram/normalize.js` builds that input in `buildBoundedInput`. `includeViews` is false on that first input because the primary page says views stay null unless that option is on. A later approved run can turn `includeViews` on only after the first charge is known. The primary page says that option does not change the row price. That claim is documentation, not a measured charge.

No test accounts are listed here. None were supplied, and none were invented.

## 4. Primary Actor evaluation

Actor: `instagram-data-api/instagram-scraper`.

Evaluated from the public Actor page only. **Not executed.**

The published reel sample includes `shortCode`, `url`, `ownerUsername`, `ownerVerified`, `ownerPrivate`, `ownerProfilePicUrl`, `takenAt`, `views`, `likes`, `comments`, `durationSec`, `caption`, `videoUrl`, and `coverUrl`. It does not include a numeric `id` or `ownerId`. The page says a row can have up to 194 fields and that hidden counts come back as `null`, not as a fake `0`. The field table describes views as "plays (reels) or views as Instagram counts them", so this Actor's own description does not keep views and plays apart. `includeViews` false leaves views null and lists them in `notCollected`.

Profile details are named in the field table (username, followers) and `resultsType: "details"` is documented. A full profile JSON sample was not in the fetched page. Stable profile id, biography, posts count, and following count for this Actor are **not confirmed** by a sample or a live call.

`includeContacts` and `includeNestedComments` must stay false. The page says the contacts option returns business email, phone, and address.

## 5. Fallback Actor evaluation

Actor: `apify/instagram-scraper`.

Evaluated from the public Actor page only. **Not executed.**

The profile sample includes `id`, `username`, `url`, `fullName`, `biography`, `followersCount`, `followsCount`, `postsCount`, `private`, `verified`, and `profilePicUrl`. The image sample includes `id`, `type: "Image"`, `shortCode`, `caption`, `url`, `commentsCount`, `displayUrl`, `likesCount`, `timestamp`, `ownerUsername`, and `ownerId`. The reel sample uses `type: "Video"`, `productType: "clips"`, `videoUrl`, `videoDuration`, `videoViewCount`, and `videoPlayCount` as separate fields. Carousels are `type: "Sidecar"` in the Actor's Apify-style naming. The page says each content type has its own output schema and that different outputs are not combined in one run.

The samples also embed `latestComments`. This phase must not request comment threads. A post row can still contain a comment count. That count is not a comment body.

## 6. Field availability matrix

Labels:

- **DOCUMENTED** — present in the fetched official sample or field table.
- **NOT IN SAMPLE** — not in the fetched sample. The Actor may still return it. Live status is unknown.
- **NOT RUN** — no Actor call, so nothing was observed.

Missing values in the normalizer stay `null` with `availability: "missing"` or `"null_from_provider"`. They are never stored as `0`.

### Profile

| Field | Primary | Fallback |
| --- | --- | --- |
| Stable profile id | NOT IN SAMPLE | DOCUMENTED as `id` |
| Username | DOCUMENTED in the field table | DOCUMENTED as `username` |
| Display name | NOT IN SAMPLE | DOCUMENTED as `fullName` |
| Biography | NOT IN SAMPLE | DOCUMENTED as `biography` |
| Profile image URL | DOCUMENTED on the reel sample as `ownerProfilePicUrl` | DOCUMENTED as `profilePicUrl` |
| Followers count | DOCUMENTED in the field table as followers | DOCUMENTED as `followersCount` |
| Following count | NOT IN SAMPLE | DOCUMENTED as `followsCount` |
| Posts count | NOT IN SAMPLE | DOCUMENTED as `postsCount` |
| Public/private | DOCUMENTED on the reel sample as `ownerPrivate` | DOCUMENTED as `private` |
| Verified | DOCUMENTED on the reel sample as `ownerVerified` | DOCUMENTED as `verified` |
| Profile URL | DOCUMENTED as `url` for the content row | DOCUMENTED as `url` |

### Content

| Field | Primary | Fallback | Notes |
| --- | --- | --- | --- |
| Stable content id | NOT IN SAMPLE for the reel JSON. `shortCode` is present | DOCUMENTED as `id` and `shortCode` | Do not treat shortCode as the same thing as numeric id until a live row shows both |
| Creator id | NOT IN SAMPLE | DOCUMENTED as `ownerId` | |
| Creator username | DOCUMENTED as `ownerUsername` | DOCUMENTED as `ownerUsername` | |
| Post URL | DOCUMENTED as `url` | DOCUMENTED as `url` | |
| Content type | DOCUMENTED as `type` (`reel`, and the page also names photo, carousel, video) | DOCUMENTED as `Image`, `Video`, `Sidecar` | |
| Reel identification | DOCUMENTED as `type: "reel"` and `productType: "clips"` | DOCUMENTED as `productType: "clips"` on a `Video` row | Fallback reel flag is derived from `productType` in the normalizer and marked `derived: true` |
| Caption | DOCUMENTED | DOCUMENTED | |
| Publishing timestamp | DOCUMENTED as `takenAt` | DOCUMENTED as `timestamp` | Invalid values stay invalid. They are not replaced with the collection time |
| Likes count | DOCUMENTED as `likes`. Page says empty when the author hides counts | DOCUMENTED as `likesCount` | |
| Comments count | DOCUMENTED as `comments` | DOCUMENTED as `commentsCount` | Count only. Comment bodies are out of scope |
| Views | DOCUMENTED as `views`, and the page equates reel views with plays | DOCUMENTED as `videoViewCount` | Direct field. Not a substitute for plays |
| Plays | NOT IN SAMPLE as a separate field | DOCUMENTED as `videoPlayCount` | The fallback sample shows views and plays as different numbers |
| Reach / impressions | NOT IN SAMPLE | NOT IN SAMPLE | Not collected and not invented |
| Video duration | DOCUMENTED as `durationSec` | DOCUMENTED as `videoDuration` | |
| Thumbnail URL | DOCUMENTED as `coverUrl` | DOCUMENTED as `displayUrl` | |
| Video media URL | DOCUMENTED as `videoUrl` | DOCUMENTED as `videoUrl` | See section 9 |
| Carousel | Named in the field table | DOCUMENTED as `Sidecar` | |

Every live cell above is **NOT RUN**.

## 7. Reliability test results

Command, from the UGC worktree:

```bash
node --test feasibility/instagram/normalize.test.js
```

Result: 9 passed, 0 failed, 0 skipped. Duration about 50 ms. No network access.

| Case | How it was tested | Result |
| --- | --- | --- |
| Valid profile | Synthetic primary profile | Pass. Null following count stays null |
| Valid reel | Synthetic primary reel | Pass. Views stay separate from missing plays |
| Image post | Synthetic fallback image | Pass |
| Carousel | Synthetic `Sidecar` | Pass |
| Missing metrics | Omitted likes | Pass. Availability `missing`, value null |
| Duplicate content | Same source id from both shapes | Pass. First kept, second reported |
| Invalid timestamp | `not-a-date` | Pass. Availability `invalid` |
| Unsupported type | `story` | Pass. Not coerced into image or reel |
| Invalid credentials | Mocked 401 | Classified `invalid_credentials`. Fallback not eligible |
| Rate limit | Mocked 429 | `retry_primary`. Fallback not eligible |
| Timeout | Mocked timeout | `retry_primary`. Fallback not eligible |
| Insufficient credits | Mocked credit error | `stop`. Fallback not eligible because both Actors use one account |
| Temporary failure | Mocked 503 | `retry_primary`. Fallback not eligible |
| Invalid profile URL | Mocked input error | `reject_input` |
| Unavailable profile | Mocked `profile_unavailable` | `record_missing` |
| Empty results | Mocked `empty_results` | `record_empty` |

No live invalid-account request was sent. Actor run ids do not exist. Which of these mocked codes the real Actors return is **NOT VERIFIED**.

Future fallback, still not implemented, is justified only when the primary Actor lacks a required field that the fallback documents, or when the primary Actor fails and a retry still fails for a reason other than credentials, credit, or a bad URL. Credit failure must stop both Actors. `UGC_PROVIDER_FALLBACK_ENABLED` stays false.

## 8. Actual costs and projected costs

Actual expenditure in this phase: **$0**. No run id, duration, billable event, or invoice was produced.

The table below is list-price arithmetic from the first page scrape, not a measured charge. The account plan is `FREE`, so section 14 is the price table that matches the account. Neither table is an invoice.

| Workload | Primary arithmetic | Fallback arithmetic at the Free list price |
| --- | --- | --- |
| 1 account, 1 profile + 5 posts, 2 runs | about `$0.002` plus two run fees | 6 results at `$2.70` / 1,000, about `$0.016` |
| 10 accounts, same shape | about `$0.02` | about `$0.16` |
| 600 accounts, 1 profile + 20 posts | about `$3.74` before run fees | about `$34` at `$2.70` / 1,000 |

The V4.0 planning figure of ₹2,680 per month was not converted with a verified rate and was not reconciled to an Apify invoice. Section 14 replaces the Starter arithmetic with the FREE-tier prices that match this account's plan id. Those figures are still list prices. The one-account run stays blocked because spend approval, data-use permission, and profile URLs are not recorded.

## 9. Media accessibility

From the published samples, both Actors return `videoUrl` and a cover or `displayUrl`. The fallback comment sample in the same page shows a CDN URL with query parameters such as `oe` and `oh`. The normalizer marks that pattern as `appears_signed`. Neither sample states an expiry time. `inspectMediaUrl` therefore records `expiry: null`.

No URL was requested. Temporary behavior, HTTP status, and file format were not observed. Gemini compatibility is `not_tested`. Phase 0E is the video test. This phase does not download or store media.

## 10. Security and data-use restrictions

- The Apify token stays in the original gitignored `.env`. It is not in the UGC worktree, this report, or the fixtures.
- Fixtures use `example_creator` and `example.cdninstagram.com`. They are not real accounts.
- Contacts, comment bodies, stories, and private profiles are out of the bounded input.
- Phase 0B still marks Instagram collection as `REQUIRES APPROVAL` under Apify's customer-legality clause and the unread Meta terms. Public pages are not approval to collect them.
- `UGC_COMMENT_COLLECTION_ENABLED=false`.

## 11. Outstanding blockers

1. Approve the reduced cap: `$0.50` primary, `$0.50` fallback, `$1.00` combined, and no paid subscription. Remaining free credit at the last read was `$4.998478`. Do not paste the token.
2. Record organizational permission for the public-profile sample. Phase 0B still has no approved matrix row.
3. Supply up to 10 public profile URLs, and name which single URL is first. Include the requested mix only where the accounts are actually approved: small, medium, large, reels-heavy, mixed posts, and more than one language.
4. Put a UGC-only env file in the UGC worktree before a later run. Do not copy the rest of the GuideXpert `.env`.
5. After the one-account, five-item run, stop and reconcile the Apify charge before any wider run. Set `maxTotalChargeUsd` on that run. The fallback price object publishes a minimum cap of `$0.0027`.

## 12. Final recommendation

Keep `instagram-data-api/instagram-scraper` as the intended primary Actor and `apify/instagram-scraper` as the fallback. That is the approved architecture, not a measured selection. The fallback's published samples are the clearer profile and play-count reference. The primary's published price is lower. Neither fact has been checked with a run.

Do not enable automatic fallback. Do not start YouTube or Gemini work on the claim that Instagram collection is proven.

## 13. Verdict

**CONDITIONAL PASS**, superseded by section 15.

The one-account comparison ran, the charges were read from the Actor runs, and the identifiers and engagement counts agreed across the two Actors. The pass is conditional because the sample is one profile, saves and shares were null, the primary Actor has no separate play count, and the five posts include a collab from another account. No production files were modified.

## 14. Live continuation preflight — 30 November 2026

This section is the preflight written before the owner approval. The approval, the profile URL, and the measured runs are in section 15. Do not use this section as the current account balance.

The continuation request said the remaining manual setup was completed. That statement was not treated as a credit balance, a permission record, or a profile list. Those inputs were checked directly. The missing ones were not invented, and no Actor run was started.

### 14.1 Preflight

| Check | Result |
| --- | --- |
| Workspace | `/Users/venkatesh/Guidexpert/GuideXpert-Backend-ugc` |
| Branch and commit | `feat/ugc-intelligence-platform` at `0ac99d37b05aae1cfdd570da9eac377c53351bff` |
| UGC `.env` | Absent. `git check-ignore` matches `.env` and `.env.local` through `.gitignore` line 20 |
| Token location | `APIFY_API_TOKEN` is set only in the original checkout `GuideXpert-Backend/.env`. That file also holds unrelated production credentials. It was not copied |
| Feature flags | `UGC_ENABLED`, `UGC_LIVE_SYNC_ENABLED`, `UGC_PROVIDER_FALLBACK_ENABLED`, `UGC_CLASSIFICATION_ENABLED`, and `UGC_COMMENT_COLLECTION_ENABLED` are `false` |
| Account read | `GET /v2/users/me`, `/users/me/limits`, and `/users/me/usage/monthly`. This is an account read, not an Actor run |
| Plan | `FREE`, `isPaying: false`, `monthlyUsageCreditsUsd: 5`, `maxMonthlyUsageUsd: 5` |
| Cycle | 2 November 2026 00:00 UTC through 1 December 2026 23:59 UTC |
| Already consumed | `$0.001522`. Line items are dataset, key-value, and request-queue storage. Actor compute units are `0` |
| Remaining | `$4.998478` |
| Spend control | Current Apify OpenAPI for `POST /v2/actors/{actorId}/runs` includes optional `maxTotalChargeUsd` and `maxItems`. The parameter description says it caps the total charged for all pricing models. It was not used, because no run was sent |
| Recorded budget approval | Absent |
| Recorded data-use permission | Absent. Phase 0B matrix is unchanged |
| Approved profile URLs | Absent from the UGC docs, the env files, and the worktree |

The earlier `$2 + $2 + $1` proposal is withdrawn. The current proposal is `$0.50` for the primary Actor, `$0.50` for the fallback Actor, and `$1.00` combined, with no paid subscription. That fits inside the last recorded remaining credit of `$4.998478`. It is not approved yet.

The current public Actor pricing object, effective 4 November 2026 for the primary and 20 February 2026 for the fallback, gives these FREE-tier event prices:

| Event | Primary FREE tier | Fallback FREE tier |
| --- | --- | --- |
| Actor start | `$0.0005` per GB, minimum one event | Not a separate event in the current object |
| Profile | `$0.000693` | Included in the result event |
| Post or reel | `$0.000308` | `$0.0027` per result |
| Post details | `$0.000594` | Included in the result event |
| Comment | `$0.000297` | Not part of this test |
| Minimum `maxTotalChargeUsd` published on the Actor | Not present on the current primary price object | `$0.0027` |

The fallback price object can refuse a cap below `$0.0027`. A one-account primary sample at the FREE post and profile prices is about `$0.003` to `$0.005` before unexpected extra events. That is a list-price estimate, not a charge.

### 14.2 Actor runs

No run id. No duration. No returned profile count. No returned content count. No sanitized provider response. No public-reference comparison.

### 14.3 Field matrix and provider comparison

The matrix in section 6 is unchanged. Every live cell is still **NOT RUN**. Primary and fallback completeness, reel discovery, engagement fields, identifiers, media URLs, duration, and cost cannot be compared from a measured run.

### 14.4 Expenditure

| Item | Amount |
| --- | --- |
| Actor runs in this phase | `$0` |
| Account storage already on the cycle before this preflight | `$0.001522` |
| Remaining monthly credit after that storage | `$4.998478` |

### 14.5 Projection, still not a measurement

Assumptions: plan stays FREE, only profile plus post or reel events are charged, comments and stories stay off, and one profile plus 20 content items is the monthly shape per account. Primary arithmetic uses `$0.000693` per profile and `$0.000308` per post or reel, plus one `$0.0005` start per run. Fallback arithmetic uses `$0.0027` per result.

| Workload | Primary list-price arithmetic | Fallback list-price arithmetic |
| --- | --- | --- |
| 1 account, 1 profile + 5 posts, 2 starts | about `$0.0037` | 6 results, about `$0.016` |
| 10 accounts, same shape | about `$0.037` | about `$0.16` |
| 600 accounts, 1 profile + 20 posts | about `$4.12` plus start fees | about `$34` |

The V4.0 figure of ₹2,680 per month is still an unverified planning number. `$4.12` fits inside a `$5` free credit month only for that exact primary shape. It does not fund the fallback, comments, history, or a second collection pass. It is not an invoice.

### 14.6 Media URLs

No live URL was returned. Expiry and Gemini compatibility remain untested.

### 14.7 Normalization tests

Re-run from the UGC worktree:

```bash
node --test feasibility/instagram/normalize.test.js
```

9 passed, 0 failed. The normalizer and fixtures were not rewritten.

### 14.8 Confirmed findings

- The configured token can read this Apify account.
- The account is on the free plan, with `$4.998478` left in the current cycle.
- Apify exposes `maxTotalChargeUsd` on the run endpoint.
- The two Actors still publish different prices and field names.
- Feature flags that would turn on product collection, fallback, classification, or comments are false.

### 14.9 Still unresolved

- No owner record approves the test spend.
- No counsel or owner record approves Instagram collection.
- No approved profile URL exists, so the first account cannot be selected.
- The UGC worktree has no env file of its own.
- No live field, media, or cost result exists.

### 14.10 Recommendation

Keep the primary and fallback Actor ids as already chosen. Do not run either Actor until three records exist: a profile URL list, a data-use approval, and a spend cap that is at or below `$4.998478` including the reserve. Put only the Apify token and UGC flags in a gitignored env file inside the UGC worktree. Do not copy the rest of the GuideXpert env file.

Phase 0D does not start from this preflight.

## 15. Measured one-account comparison — 30 November 2026

Approved profile: `https://www.instagram.com/___venkat.__.32/`.

Caps sent to Apify on every run: `maxItems` equal to the requested count, `memory=256`, and `maxTotalChargeUsd`. Primary caps were `$0.10` for the profile and `$0.40` for the posts. Fallback caps were the same. Contacts, nested comments, and raw Instagram payloads were off on the primary. The fallback schema has no contact switch. `includeViews` was true only on the primary posts run.

No video file was downloaded. Comment text returned by the fallback was discarded and is not recorded here. Signed media query strings are not recorded.

### 15.1 Runs and measured charges

`usageTotalUsd` is the figure from the Actor run after it stopped changing. The account's pay-per-event total after all four runs was `$0.019433`, which matches the four run totals. That is a measured charge, not a list-price estimate.

| Actor | Run | Request | Duration | Returned | Charged events | `usageTotalUsd` |
| --- | --- | --- | --- | --- | --- | --- |
| Primary | `J9SYJkmYLB61BwgZh` | 1 profile | 10.048 s | 1 | start 1, profile 1 | `$0.001193` |
| Primary | `XP0lHfo7t7lHzRlut` | 5 posts | 43.913 s | 5 | start 1, post 5 | `$0.002040` |
| Fallback | `cpI7Za7TsefnwwWfM` | 1 profile | 16.699 s | 1 | result 1 | `$0.002700` |
| Fallback | `p3AwZvFGsp6d9XZVP` | 5 posts | 73.927 s | 5 | result 5 | `$0.013500` |

| Total | Measured |
| --- | --- |
| Primary | `$0.003233` |
| Fallback | `$0.016200` |
| Combined | `$0.019433` |
| Cost per collected profile | Primary `$0.001193`, fallback `$0.002700` |
| Cost per collected post, including that run's start fee | Primary `$0.000408`, fallback `$0.002700` |
| Remaining free credit after the runs | `$4.978923` of `$5` |

The primary posts run first reported `$0.001732` and then settled at `$0.002040`. The fallback profile run first reported `$0`. Both were re-read before they were treated as final. The FREE-tier list prices match these settled totals: primary start `$0.0005`, profile `$0.000693`, post `$0.000308`; fallback `$0.0027` per result.

### 15.2 Profile

Both Actors returned the same public profile values.

| Field | Primary source | Fallback source | Result |
| --- | --- | --- | --- |
| Profile id | `id` | `id` | `44314487500` on both |
| Username | `username` | `username` | `___venkat.__.32` |
| Display name | `fullName` | `fullName` | Present and identical |
| Biography | `biography` | `biography` | Present, 14 characters, on both |
| Profile image | `profilePicUrl` | `profilePicUrl` | Present. Fallback URL has a query string |
| Followers | `followers` | `followersCount` | 645 |
| Following | `following` | `followsCount` | 398 |
| Posts | `posts` | `postsCount` | 10 |
| Private | `isPrivate` | `private` | false |
| Verified | `isVerified` | `verified` | false |
| Profile URL | `profileUrl` | `url` | Present |

Contact fields on the primary row were null and listed in `notCollected`: `publicEmail`, `publicPhone`, `contactMethod`, `whatsapp`, `city`, `address`, and `zip`. `reelsCount` was also not collected. Nothing in those fields was stored.

There is no separate Instagram website check. The reference is the agreement between the two Actors.

### 15.3 Content

Both runs returned the same five ids. Four are carousels owned by the approved profile. One is a collab Reel whose author is `sushma_journal` (`ownerId` `80086680755`). The primary row labels that author split. Counts below are the approved account's own carousels first, then the collab Reel. Likes and comment counts matched exactly.

| Shortcode | Type, primary / fallback | Likes | Comment count | Caption | Views field | Play field |
| --- | --- | --- | --- | --- | --- | --- |
| `DaxoX5GIIer` | `carousel` / `Sidecar` | 89 | 2 | Primary null. Fallback empty string | null | absent |
| `DanBHITIMbZ` | `carousel` / `Sidecar` | 96 | 3 | Primary null. Fallback empty string | null | absent |
| `DXoYTxGjdrj` | `carousel` / `Sidecar` | 117 | 2 | Primary null. Fallback empty string | null | absent |
| `DV3ymC5kXhT` | `carousel` / `Sidecar` | 120 | 7 | Present, 1 character, on both | null | absent |
| `DaK8b0FOpqF` | `reel` / `Video` + `clips` | 432 | 10 | Present, 147 characters, on both | Primary `views` and `viewsInstagram` are both 14877. `viewsFacebook` is null | Fallback `videoPlayCount` is 14877. `videoViewCount` is absent |

The Reel's primary URL is `/reel/DaK8b0FOpqF/`. The fallback URL for the same id is `/p/DaK8b0FOpqF/`. Duration is 29.133 seconds on the primary and 29.133333 seconds on the fallback.

`views` and `videoPlayCount` are different source fields. On this one Reel they hold the same number. That does not make views, plays, reach, and impressions interchangeable. Carousels have no view count and no play count. The primary Actor has no play field. The fallback Actor has no view field on this Reel.

The primary posts status text said views, saves, shares, and reposts require a paid Apify plan. Saves, shares, and reposts came back null. The Reel view count was still populated. `likesHidden` was false on every row.

Primary `slidesCount` was 6, 6, 8, and 9 for the four carousels. The fallback returned six child posts for each carousel and none for the Reel. Primary `engagementRate` was present on the four carousels and null on the Reel. For the first carousel, `(89 + 2) / 645 * 100` equals the returned 14.1085. That value is calculated by the provider from likes, comments, and followers. It is not reach or impressions.

The existing normalizer keeps the primary `views` value and the fallback `videoPlayCount` value on separate fields. An empty-string caption is marked present rather than missing. A null caption is marked missing. Neither becomes zero.

### 15.4 Media

Primary cover and video URLs are on `instagram.fwnp1-1.fna.fbcdn.net` and include a query string. Each primary row has `mediaUrlsExpireAt`. The Reel expiry read was `2026-12-01T21:52:52Z`. The carousel cover expiries read were on 4 December 2026. The fallback image and video URLs also include a query string and have no expiry field. Gemini compatibility was not tested. No media file was stored.

The fallback posts output included `latestComments` and `firstComment` even though the input did not request comments. The bodies were removed from the local copy. A production collector has to drop those fields before storage.

### 15.5 Projection from measured prices

These projections multiply the settled unit prices. They are not invoices.

| Shape | Primary | Fallback |
| --- | --- | --- |
| This test, 1 profile + 5 posts | `$0.003233` measured | `$0.016200` measured |
| 600 accounts, 1 profile + 20 posts, no comments and no extra events | about `$4.71` | about `$34.02` |

The ₹2,680 planning figure was not converted with a verified exchange rate. At the measured free-plan prices, the primary shape fits inside one `$5` free-credit month and the fallback shape does not. A paid Apify plan would change both prices. Views, saves, and shares were not fully available on this free plan.

### 15.6 Recommendation

Keep `instagram-data-api/instagram-scraper` as the primary Actor. On this profile it returned the stable ids, the profile counts, likes, comment counts, timestamps, carousel size, Reel duration, a Reel view count, and an expiring media URL, at about one sixth of the fallback's post price.

Use `apify/instagram-scraper` only when a later phase needs an explicit `videoPlayCount` or when the primary run fails for a reason other than credit, credentials, or a bad URL. It did not add profile fields that the primary missed. It costs more, it is slower on this sample, and its post rows include comment text by default. Automatic fallback stays off.

Phase 0D is a separate YouTube test. This Instagram result does not start it. A wider Instagram sample is still required before calling the ten-account mix complete. That wider sample needs its own approval, because this approval covered one profile and five posts.
