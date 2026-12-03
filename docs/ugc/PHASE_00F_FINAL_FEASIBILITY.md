# Phase 0F — Restricted feasibility review

Status: **RESTRICTED GO** for a future metadata-only Phase 1 prototype. This document does not start that prototype.

Verification date: 30 November 2026.

Phase 0E is **not passed**. Live Gemini classification stays blocked and disabled. No Gemini request, paid subscription, new provider, production database, deployment, cron, or feature implementation was added for this review. UGC activation flags stay false.

This is a sequencing decision. AI genre classification remains on the approved V4.0 roadmap. It is not part of the first build.

## 1. Executive summary

Phases 0A through 0E support a local admin prototype that lists public Instagram and YouTube metadata. They do not support turning on AI classification.

| Phase | Result used here |
| --- | --- |
| 0A | Repository audit complete. Stack and worktree constraints are known. Production capacity was not measured |
| 0B | Original gate **BLOCKED**. Git worktrees and local UGC keys were later added. Vercel identity, Atlas capacity, cron measurements, and the full data-use matrix remain open |
| 0C | **CONDITIONAL PASS** for one Instagram profile and five posts. Measured Apify spend `$0.019433` |
| 0D | **CONDITIONAL PASS** for one YouTube channel and five videos. Documented quota 3 shared units. Money spent `$0` |
| 0E | Offline tests passed. Live inference **BLOCKED**. No creator media was sent |

Feasibility tests recorded in those reports: Instagram 9, YouTube 10, Gemini 10. Total **29 passed, 0 failed**. Those tests were not rerun for this review.

The safe next build is an isolated metadata prototype: creator profiles, the verified Instagram primary adapter, the verified YouTube Data API adapter, public content and engagement fields those APIs actually returned, manual bounded sync, fixtures, and a basic dashboard. The Instagram fallback stays off. Genre, summary, and confidence fields must not be invented.

Implementation still needs a separate approval. This verdict is not that approval.

## 2. Verified capabilities

Verified means a local inspection or a completed provider call recorded in the Phase 0 reports.

- GuideXpert is two git repositories. The frontend is React 19, Vite 7, and Tailwind 4. The backend is Express 5.2.1 and Mongoose 9.1.5 on Node, deployed today as a Vercel Node app with MongoDB Atlas. The parent folder is not a git repository.
- UGC work belongs in the isolated worktrees, not in the dirty original backend checkout. Backend worktree: `/Users/venkatesh/Guidexpert/GuideXpert-Backend-ugc`, branch `feat/ugc-intelligence-platform`, base `0ac99d37`.
- Instagram primary Actor `instagram-data-api/instagram-scraper` returned one public profile and five posts. Stable id `44314487500`, username `___venkat.__.32`, follower, following, and post counts, likes, comment counts, carousel size, Reel duration, a Reel view count, and expiring media URLs.
- The same five content ids came back from the fallback Actor on that one comparison. Likes and comment counts matched. Views and plays stayed separate source fields. On the one Reel both numbers were 14877. That does not make them the same metric.
- YouTube `channels.list` resolved `https://www.youtube.com/@adityamusic` without `search.list`. Channel id `UCNApqoVYJbYSrni4YsbXzyQ`. Five public videos came from the uploads playlist and one batched `videos.list`. Titles, descriptions, thumbnails, duration, publish time, views, likes, and comment counts were present. A returned comment count of 0 stayed 0.
- Gemini offline guards exist: provisional taxonomy `feasibility-0`, strict JSON validation, URL guards that do not fall back from an expired or untrusted media URL to caption classification, a $1 cost gate, and cleanup checks. They do not call Gemini.
- `gemini-3.8-flash`, `gemini-3.6-flash`, and `gemini-4-hydrogen` are listed for the current key. Listing a model is not a completed classification.

Conditionally verified means one approved sample worked, and the planned wider sample did not run.

- Instagram collection, for one profile and five posts, inside a `$1` combined cap and the Apify free credit.
- YouTube collection, for one channel and five videos, at 3 documented shared quota units.
- Subscriber count `37100000` is the API value at three significant figures. It is not an exact count.
- Playlist `pageInfo.totalResults` was 20000. Channel `statistics.videoCount` was 34002. The playlist page total is not the catalog size.

## 3. Feature feasibility matrix

| Feature | Status | Evidence |
| --- | --- | --- |
| Repository layout and current stack | Verified | Phase 0A |
| Isolated UGC git worktrees | Verified | Phase 0B, 30 November 2026 |
| Production Vercel project, domain, and deployed SHA | Requires approval | Named in local config. Not read from the Vercel dashboard |
| Atlas tier, connections, storage, and backups | Blocked | No dashboard export |
| Production cron duration and failure rate | Blocked | Schedules exist in the repo. Runtime was not measured |
| Instagram primary metadata for one public profile | Conditionally verified | Phase 0C section 15 |
| Instagram fallback Actor as an automatic product path | Deferred | One comparison ran. Comment bodies arrived without being requested. `UGC_PROVIDER_FALLBACK_ENABLED` stays false |
| Instagram sample beyond one profile | Requires approval | The ten-account mix was not run |
| Instagram saves, shares, and reposts | Blocked | Null on the free plan. The primary status text said they need a paid plan |
| Instagram media download or refresh of signed URLs | Deferred | URLs and `mediaUrlsExpireAt` were observed. No file was downloaded |
| YouTube channel and recent-video metadata for one public channel | Conditionally verified | Phase 0D |
| YouTube project quota and remaining balance | Requires approval | 3 units are the documented price of the calls. The console counter was not read |
| YouTube Shorts identification | Blocked | No Shorts field. Duration and a `#Shorts` title are not a classification |
| YouTube derived scores, rankings, or full-history backfill | Blocked | Policy III.E.4 and the unverified quota. Both related flags stay false |
| YouTube statistics stored longer than 30 days | Requires approval | Non-authorized statistics, including subscriber count, have a 30-day limit |
| Gemini offline schema, URL guards, and cost gate | Verified | 10 tests. No network |
| Gemini live text or video classification | Blocked | Phase 0E. No completed classification |
| Gemini as the intended V4.0 classifier | Deferred | Still the chosen provider. Not enabled |
| Instagram or YouTube media sent to Gemini | Blocked | Not run. Prior collection approvals do not cover it |
| Human-labelled genre benchmark | Requires approval | Template only. No reviewers and no labeled rows |
| Production taxonomy | Requires approval | `feasibility-0` is a placeholder |
| Metadata-only admin prototype | Deferred | Feasible from the evidence above. Not started |
| AI genre, summary, or confidence on a screen | Blocked | Must stay absent until Phase 0E resumes and passes |

## 4. Architecture decisions

These decisions stay in force.

| Decision | Choice |
| --- | --- |
| Application stack | Existing React frontend, Express and MongoDB Atlas backend, Vercel. No Render, Redis, BullMQ, or new infrastructure |
| Workspace | UGC worktrees only. Do not branch from the dirty original backend checkout |
| Instagram primary | `instagram-data-api/instagram-scraper` |
| Instagram fallback | `apify/instagram-scraper`, disabled until unsolicited comment collection is resolved |
| YouTube | Data API v3. Known channels use `channels.list`, `playlistItems.list`, and batched `videos.list`. `search.list` is not the default |
| Views and plays | Separate source fields. Do not merge them |
| YouTube Shorts | Do not infer them |
| AI provider | Gemini remains the intended provider |
| AI runtime | Live classification blocked. `UGC_CLASSIFICATION_ENABLED`, `UGC_GEMINI_BATCH_ENABLED`, and `UGC_FULL_MEDIA_PROCESSING_ENABLED` stay false |
| Configured model id | `UGC_GEMINI_MODEL` remains `gemini-3.6-flash`. The Hydrogen call was one experiment. It does not replace that setting |
| Sync | Manual and bounded. No cron |
| Data | Isolated development data. Synthetic fixtures, plus live samples only after a fresh approval |
| Secrets | Gitignored `.env` in the UGC worktree. Do not copy the original production `.env` |

A metadata prototype can call the verified adapters only inside that boundary. It should not add a production route, a production model write, or a scheduled job. YouTube API statistics, if a later approved sample is stored even in a development database, still need a 30-day deletion or refresh rule before that storage. Fixture data is not YouTube API data.

## 5. Measured expenditure

Measured means a provider usage field or a documented unit price for a call that returned. Reservations are not invoices. Planning figures are not spend.

| Item | Amount | Kind |
| --- | --- | --- |
| Apify, four runs on one profile | `$0.019433` | Measured. Primary `$0.003233`, fallback `$0.016200`. Remaining free credit after the runs was `$4.978923` of `$5` |
| YouTube Data API | `$0` | Measured money. 3 documented shared quota units. Project quota unverified |
| Gemini completed generations | none | No usage object was reconciled |
| Gemini actual charges | unverified | HTTP 5xx policy says those errors are not billed. Timeouts returned no body. No invoice was read |
| Gemini reservations against the `$1` cap | `$0.025821` | Allowance, not a bill. See Phase 0E |
| Remaining Gemini test cap | `$0.974179` | `$1` minus `$0.025821` |

The `$0.974671` figure was the balance before the Hydrogen timeout allowance of `$0.000492`. The ledger that adds to `$1` is `$0.025821` reserved and `$0.974179` remaining.

Phase 0B itself spent nothing. The later one-account approvals were smaller than the unapproved `$15` / `$15` / `$25` proposal in that report.

## 6. Revised cost assumptions

Keep the V4.0 planning figures as planning figures. Do not replace them with this sample.

| Planning line | Figure | How to treat it |
| --- | --- | --- |
| Apify | ₹2,680 / month | Unverified exchange rate. At measured free-plan primary prices, 600 accounts with one profile and 20 posts is about `$4.71`. The fallback shape is about `$34.02` and does not fit a `$5` free credit. The prototype should not use the fallback |
| YouTube | ₹0 inside quota | 300 channels and five new videos a day is 630 documented shared units, inside the published 10,000-unit default. This project's quota was not read. Full history for the tested channel is about 681 playlist pages and is out of scope |
| Gemini | ₹7,582 / month | Unchanged. Phase 0E did not measure a production token rate. Documented low-resolution media-input illustrations stay in the Phase 0E report and do not replace this figure |
| Planning total | ₹10,262 / month | Planning |
| Provisional allocation | ₹13,000 / month | Not a development authorization |

Metadata-only Phase 1, if approved later, has no Gemini spend. New Instagram or YouTube calls need their own cap. The remaining Apify free credit and the remaining Gemini `$0.974179` are not a blank check.

## 7. Outstanding blockers

1. Representative Instagram and YouTube testing. One profile and one channel are not the planned 10-account and 300-channel workloads.
2. Gemini backend inference. `generateContent` on `gemini-3.8-flash` returned HTTP 503. `generateContent` on `gemini-3.6-flash` timed out. Interactions on `gemini-3.6-flash` returned HTTP 503. Interactions on `gemini-4-hydrogen` timed out with 0 bytes. Playground success on Hydrogen was not repeated from `curl`.
3. Instagram-to-Gemini video processing. Not run. Signed URLs expire. An expired URL must not be classified from its caption.
4. YouTube-to-Gemini video processing. Not run. YouTube URL input is a documented preview, and sending Data API material to Gemini for a new classification needs its own approval.
5. Human-labelled classification evaluation. No reviewers, no shared labels, no agreement statistic.
6. Platform data-use restrictions. The owner approved one public Instagram profile and one public YouTube channel. The Phase 0B matrix was not signed as organizational approval. Free-tier Gemini content may be used to improve Google's products. YouTube non-authorized statistics have a 30-day storage limit, and derived metrics need YouTube's audited program.
7. YouTube quota verification. The Cloud Console counter was not opened.
8. YouTube Shorts identification. Unsupported on the returned resource.
9. Production infrastructure capacity. Vercel project identity, Atlas capacity, and cron runtime are unmeasured.
10. Instagram fallback comment bodies. The fallback returned comment text that was not requested. Automatic fallback stays off.
11. Gemini billing evidence. The owner reports a free-tier key on the Default Gemini Project. No usage dashboard or invoice was read for the failed calls.

## 8. Restricted Phase 1 scope

In scope only after a later implementation approval:

- An isolated UGC admin interface in the UGC worktrees.
- Creator profile management for accounts the owner has approved.
- An Instagram metadata adapter using the primary Actor only.
- A YouTube metadata adapter using Data API v3, without `search.list` for a known channel URL.
- A public content list.
- Engagement fields the verified calls actually returned: Instagram likes, comment counts, and Reel views where present; YouTube views, likes, and comment counts. Saves, shares, plays, and Shorts stay absent rather than guessed.
- Manual bounded synchronization. No cron.
- Isolated development data. No production database.
- Synthetic fixtures, plus live samples only when that sample is separately approved.
- A basic dashboard of those metadata fields.

Out of scope:

- Genre, summary, topic, language inference, promotional-intent labels, confidence, and any other AI result.
- Placeholder or sample AI values that could be read as model output.
- Fallback Actor, comment bodies, contact fields, media download, and signed-URL refresh for classification.
- YouTube derived analytics, extended history, and Shorts labels.
- Gemini calls, batch classification, and full media processing.
- Production deploy, production writes, and new infrastructure.

`UGC_ENABLED` may be designed as a flag. It stays false until implementation is approved and the acceptance checks below pass in the isolated environment.

## 9. Phase 1 acceptance criteria

A later implementation is acceptable only when all of these are true:

- The admin surface is reachable only in the isolated UGC environment.
- All current UGC activation flags that enable live product behavior are still false in production.
- Creator records show platform, profile URL, stable id, and display name from the adapter or from a fixture. Missing fields stay empty.
- Instagram rows come from the primary Actor shape. Fallback is not called.
- YouTube rows come from `channels.list`, `playlistItems.list`, and `videos.list`. Subscriber count is labelled as the rounded API value.
- Content rows show the engagement fields that were present and do not fill missing saves, shares, plays, dislikes, or Shorts.
- Views and plays are not combined into one number.
- The dashboard has no genre, summary, or confidence column.
- Sync is a manual action with an explicit item cap. It does not run on a timer.
- Fixture mode works with no network call.
- A live sample, if used, matches a written approval and stops at that approval's cap.
- YouTube API statistics are not stored until the 30-day deletion or refresh rule exists.
- No production database, production deploy, or cron change is included.
- Tests cover empty fields, a collab item owned by another Instagram account, a zero YouTube comment count, and the absence of AI fields.

## 10. Conditions for resuming Gemini testing

Resume Phase 0E only as a new explicit test. Do not treat this review as a pass.

1. The owner names the model id and the endpoint. `UGC_GEMINI_MODEL` stays `gemini-3.6-flash` until that choice is written down.
2. One text call returns a completed HTTP response, the output text, and a usage object.
3. That usage reconciles. Interactions usage is `total_input_tokens`, `total_output_tokens`, `total_thought_tokens`, and `total_tool_use_tokens`. It is not the `generateContent` usage shape. Thought tokens are not added twice.
4. The reconciled estimate, plus the `$0.025821` reservation, stays inside the remaining `$1` cap unless the owner raises the cap.
5. AI Studio usage or an invoice shows whether the failed calls and the new call were charged. A missing usage object is not a measured `$0`.
6. The next call, if the text call succeeded, is one synthetic algebra video at low resolution, with the misleading caption. It must return schema-valid JSON whose evidence cites the picture or the speech rather than the cooking caption.
7. Creator Instagram and YouTube media stay out until a separate approval. Free-tier data-use terms have to be accepted for that content, or the project has to be on a paid tier whose terms do not use prompts to improve Google's products.
8. A human review protocol exists before any AI field is shown to an admin as a product result.
9. `UGC_CLASSIFICATION_ENABLED` stays false until those conditions pass.

## 11. Verdict

**RESTRICTED GO** for a metadata-only Phase 1 prototype.

The Instagram primary adapter and the YouTube Data API adapter are conditionally verified on one account each. Offline Gemini guards pass. Live classification does not. A local admin surface for public metadata can be designed without AI output, without the Instagram fallback, and without production changes.

This is not approval to implement Phase 1. It is not a pass for Phase 0E. Wait for an explicit implementation approval before writing that prototype.
