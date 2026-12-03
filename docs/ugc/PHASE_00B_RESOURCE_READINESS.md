# Phase 0B — Resource Configuration and Data-Use Validation

Status: **BLOCKED**. Inspection and documentation are complete. The acceptance gate is not met.

Verification date for this report: 29 November 2026.

No application code, cron schedule, authentication rule, MongoDB setting, environment file, or deployment was changed. No Apify Actor was run. No YouTube collection call was made. No Gemini inference request was made. No database was opened. No pull, reset, stash, rebase, or merge was run. On 30 November 2026 the owner authorized isolated UGC worktrees. Those worktrees were created from the verified `origin/main` commits. They were not pushed.

The V4.0 master-plan file is not in either repository. Locked decisions below are the ones restated in the Phase 0B instruction and in `docs/ugc/PHASE_00A_REPOSITORY_AUDIT.md`. They were not re-decided here.

Labels:

- **VERIFIED** — checked in git, local files, or an official page fetched on the verification date.
- **PARTIALLY VERIFIED** — a source was read, but account, quota, or approval evidence is missing.
- **NOT VERIFIED** — the owner or a dashboard must supply the fact.
- **BLOCKED** — the missing fact stops the related live test.

This report is not legal advice and is not organizational approval.

## 1. Git integration base and worktree readiness

Fetched `origin` for both repositories. The fetch did not change the checked-out files.

### Current state

| Item | Frontend | Backend |
| --- | --- | --- |
| Checkout | `main` | `feat/support-email-ambiguous-subscription-recovery` |
| HEAD | `aa2fa725cbf933e32110de88cbada556603947dd` | `c531014d39a926abceb093f94702fc2084f24e27` |
| `origin/main` | same as HEAD | `0ac99d37b05aae1cfdd570da9eac377c53351bff` |
| Worktrees on 30 November 2026 | `GuideXpert-Frontend` on `main`, plus `GuideXpert-Frontend-ugc` | `GuideXpert-Backend` on the support-email branch, plus `GuideXpert-Backend-ugc` |
| Working tree | original checkout clean | original checkout still dirty with the pre-existing support-email and JEE files, plus untracked `docs/ugc/` |

Frontend `main` matches `origin/main` (0 ahead, 0 behind). That equality is the GitHub `main` tip. It is not proof of the Vercel production deployment.

Backend local `main` is `8defc8f98b2646c99aadb350639a965ffba6065d`. After fetch it is 4 commits ahead of `origin/main` and 61 behind. The four local-only commits are:

- `8defc8f` Attach influencer attribution to the JEE mock test admin list.
- `9f549ea` Link mock test signups to home-page visits and bound Mongo pools.
- `6324f48` Store JEE Main mock test registrations for the student form.
- `048d499` Merge branch `feat/consultancy-crm-phase-1`.

`origin/main` tip, fetched 29 November 2026:

- `0ac99d37b05aae1cfdd570da9eac377c53351bff`
- Merge pull request #83 from `saravan-guidexpert/fix/resource-pdf-otp`
- 24 November 2026, 16:55:48 +0530

The dirty backend HEAD was not moved. Its subject matches an older support-email commit message that also appears in `origin/main` history as a different hash (`ede9689`). It is not the integration base.

### Workspace created 30 November 2026

The owner authorized the isolated workspace and stated that both remote `main` hashes were verified on GitHub. A fresh `git fetch origin` on 30 November 2026 still resolved:

- Backend `origin/main` = `0ac99d37b05aae1cfdd570da9eac377c53351bff`
- Frontend `origin/main` = `aa2fa725cbf933e32110de88cbada556603947dd`

`feat/ugc-intelligence-platform` did not exist locally or on `origin` in either repository. The worktree directories did not exist. Nothing was overwritten.

| Repository | Worktree | Branch | HEAD | Original checkout |
| --- | --- | --- | --- | --- |
| Backend | `/Users/venkatesh/Guidexpert/GuideXpert-Backend-ugc` | `feat/ugc-intelligence-platform` | `0ac99d37b05aae1cfdd570da9eac377c53351bff` | Still `feat/support-email-ambiguous-subscription-recovery` at `c531014d39a926abceb093f94702fc2084f24e27` |
| Frontend | `/Users/venkatesh/Guidexpert/GuideXpert-Frontend-ugc` | `feat/ugc-intelligence-platform` | `aa2fa725cbf933e32110de88cbada556603947dd` | Still `main` at the same commit |

The branches are independent. Each exists only in its own repository. Neither has been pushed.

Commands that created them:

```bash
git worktree add -b feat/ugc-intelligence-platform \
  /Users/venkatesh/Guidexpert/GuideXpert-Backend-ugc \
  0ac99d37b05aae1cfdd570da9eac377c53351bff

git worktree add -b feat/ugc-intelligence-platform \
  /Users/venkatesh/Guidexpert/GuideXpert-Frontend-ugc \
  aa2fa725cbf933e32110de88cbada556603947dd
```

The original backend `git status --short` checksum was `5592ad50e9f32b4d3fbe86e900e68a3084cd325ed42545e881db67b277f72be0` before and after the worktree add. The original frontend status stayed empty. Support-email and JEE changes were not staged, reverted, or copied.

The new backend worktree was clean at `0ac99d3`. Only these untracked audit files were copied into it:

- `docs/ugc/PHASE_00A_REPOSITORY_AUDIT.md`
- `docs/ugc/PHASE_00B_RESOURCE_READINESS.md`

Production Vercel deployment identity is still pending dashboard verification. These commits are the verified GitHub `main` tips, not a confirmed production deploy SHA.

**Git workspace:** created. **Phase 0B overall:** still BLOCKED on Vercel, Atlas, API credentials, data-use approval, test accounts, and the test budget.

## 2. Vercel information

Repository configuration, repeated from Phase 0A and rechecked. These are file facts, not production measurements.

| Fact | Evidence | Status |
| --- | --- | --- |
| Frontend project name in `.vercel/project.json` | `gxp-frontend` | VERIFIED as a local link file |
| Backend project name in `.vercel/project.json` | `gxp-backend` | VERIFIED as a local link file |
| Frontend rewrite host | `https://gxp-new-backend.vercel.app` in `GuideXpert-Frontend/vercel.json` | VERIFIED in file |
| Vite and `.env.example` API host | `https://guide-xpert-backend.vercel.app` | VERIFIED in file |
| Backend function | one `@vercel/node` build of `server.js`, `maxDuration` 60, no memory setting | VERIFIED in `GuideXpert-Backend/vercel.json` |
| Scheduled crons | 9 paths; 8 use `*/1 * * * *`; support-email reconcile uses `*/15 * * * *` | VERIFIED in file |
| Node runtime on Vercel | no `engines` field and no `.nvmrc` | NOT VERIFIED |
| Vercel CLI | not installed in this environment | NOT VERIFIED |
| Subscription, domains, deployed branch, deployed SHA, compute usage, cron success and failure counts, preview isolation | no dashboard export was provided | NOT VERIFIED |

Unscheduled routes still exist in `routes/cronRoutes.js`: `osvi-outbound-due`, `analytics/evaluate-alerts`, `analytics/daily-report`, `support-email-retention`, `process-support-email`, and unauthenticated `/api/cron/health`. Whether an external scheduler calls them is **NOT VERIFIED**. Code does call `osvi-outbound-due` from `utils/osviOutboundProcessor.js`.

### Future UGC dispatcher, without changing current crons

A later UGC cron must be a new path and a new `crons[]` entry. It must not edit the nine existing schedules. It should claim a small MongoDB batch and return inside the existing 60 second function limit, using the same lease style already used by WhatsApp reminder jobs. A new every-minute job would share the same function and the same pool of 10 connections with the eight existing every-minute jobs. That is a contention risk for chatbot, counselling, WhatsApp, and support-email work. The safer later choice is a coarser schedule, chosen only after Vercel shows actual duration and failure rates. This report does not claim spare compute.

**BLOCKED:** production project, domain, deployed SHA, plan, runtime, memory, cron history, and failure rates.

Owner action: from the Vercel dashboard, for the production frontend and backend, record project name, production domain, Git branch, deployment SHA, plan name, Node version, function memory, last 7 days of cron duration and failures for the nine scheduled paths, and whether preview deployments run crons. Do not paste tokens.

## 3. MongoDB Atlas information

No Atlas CLI is installed. No cluster was queried. Capacity numbers below were not measured.

| Item | Result |
| --- | --- |
| Connection pattern | VERIFIED in code from Phase 0A: cached Mongoose connect, `maxPoolSize` 10, remote `autoIndex` forced off unless `ALLOW_REMOTE_AUTO_INDEX=1` |
| Change in this phase | None. Pool size and safety guard stay as they are |
| Cluster tier, region, max connections, current connections, peak connections, CPU, storage, database name, backups, last successful backup, restore owner, spare capacity | NOT VERIFIED |

Future UGC collections can use the existing `connectDB` helper and an explicit index script. They must not enable remote automatic index builds. Suitability for 10 prototype accounts, and later 600 accounts, is **not** established. Workload testing has not been done. Snapshot growth from raw creator payloads remains an open capacity risk.

**BLOCKED:** Atlas capacity and backup status.

Owner action: from Atlas, record cluster name, tier, region, connection limit, current and peak connections, CPU, storage used, database name, backup enabled or not, last successful snapshot time, and the person who can restore. Do not paste the connection string.

## 4. API account and credential readiness

Local dotenv files were scanned for names only. Values were not printed.

| Name | `.env` | `.env.local` | `.env.example` | `.env.vercel` |
| --- | --- | --- | --- | --- |
| `APIFY_API_TOKEN` | absent | absent | absent | absent |
| `YOUTUBE_API_KEY` | absent | absent | absent | absent |
| `GEMINI_API_KEY` | absent | absent | absent | absent |
| `UGC_GEMINI_MODEL` | absent | absent | absent | absent |
| `UGC_ENABLED` | absent | absent | absent | absent |
| `MONGODB_URI` | set | set | placeholder | absent |
| `ADMIN_JWT_SECRET` | set | set | placeholder | absent |
| `CRON_SECRET` | set | set | commented | absent |
| `GUIDEXPERT_CRON_SECRET` | absent | set | placeholder | absent |
| `LLM_API_KEY` | absent | set | commented | absent |

`.env.vercel` exists and does not contain these names. It was not printed. Vercel production environment presence is **NOT VERIFIED**. A local `.env` is not production configuration.

`LLM_API_KEY`, embedding variables, and `GOOGLE_SHEETS_CREDENTIALS_JSON` must not be reused as the Apify, YouTube, or Gemini credentials.

None of the three UGC credentials are configured in the scanned local files. No owner statement approved a reduced live-test scope that would waive them. Live calls stay off.

### Proposed configuration

Do not put this block into a tracked env file until a later phase, and never commit secret values. Suggested flags stay off.

```env
UGC_ENABLED=false
UGC_LIVE_SYNC_ENABLED=false
UGC_CLASSIFICATION_ENABLED=false

APIFY_API_TOKEN=
UGC_INSTAGRAM_PRIMARY_ACTOR=instagram-data-api/instagram-scraper
UGC_INSTAGRAM_FALLBACK_ACTOR=apify/instagram-scraper

YOUTUBE_API_KEY=

GEMINI_API_KEY=
UGC_GEMINI_MODEL=
UGC_GEMINI_BATCH_ENABLED=false

UGC_PROVIDER_FALLBACK_ENABLED=false

UGC_FULL_MEDIA_PROCESSING_ENABLED=false
UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED=false
UGC_EXTENDED_HISTORY_ENABLED=false
UGC_COMMENT_COLLECTION_ENABLED=false

UGC_APIFY_MONTHLY_BUDGET_USD=
UGC_GEMINI_MONTHLY_BUDGET_USD=
```

Cron authentication, when a UGC cron is added later, should keep the existing `GUIDEXPERT_CRON_SECRET` or `CRON_SECRET` check in `utils/cronSecret.js`. That secret is not a substitute for an admin JWT.

Storage plan, not implemented:

- Server-side only, in the backend Vercel project environment or a local untracked `.env`.
- Absent from the frontend, from `VITE_*` variables, from logs, and from git.
- Separate keys from `LLM_API_KEY`.
- YouTube key restricted to the YouTube Data API and to the backend caller.
- Gemini key on a billed Cloud project so paid-service data terms apply. See section 6.

### Apify

Account, subscription, and balance: **NOT VERIFIED**. Actor visibility inside the owner's Apify UI: **NOT VERIFIED**. Account-interface access would still not prove a successful run. That test is Phase 0C and is not authorized now.

Published Actor references, fetched 29 November 2026. Prices are the publisher's listed rates, not an invoice.

Primary: [instagram-data-api/instagram-scraper](https://apify.com/instagram-data-api/instagram-scraper)

- Pay per event, plus a published `$0.0005` per run.
- Starter examples from that page: posts and reels `$0.28` / 1,000; profiles `$0.63` / 1,000; comments `$0.27` / 1,000. Business posts were listed at `$0.20` / 1,000. Free posts were listed at `$0.308` / 1,000.
- The page says private or missing items are returned as a free explanatory row and are not charged.
- Input fields published there: `directUrls`, `inputFile`, `resultsType`, `resultsLimit`, `onlyPostsNewerThan`, `onlyPostsOlderThan`, `skipPinnedPosts`, `minViews`, `includeViews`, `includeContacts`, `includeNestedComments`, `search`, `searchType`, `searchLimit`, `datasetId`, `officialFieldNames`, `addSummaryRow`, `includeRaw`, `returnWithinSecs`.
- `includeContacts` requests public business email, phone, and address. Leave it off unless a later approval allows it.
- `includeNestedComments` collects replies. Leave it off while `UGC_COMMENT_COLLECTION_ENABLED=false`.

Fallback: [apify/instagram-scraper](https://apify.com/apify/instagram-scraper)

- Pay per result. Published examples: Free `$2.70` / 1,000, Starter `$2.30` / 1,000, Scale `$1.90` / 1,000, Business `$1.50` / 1,000.
- The page says URL mode and search mode are not mixed, and URLs win if both are set.
- Input fields published there: `resultsType`, `directUrls`, `resultsLimit`, `onlyPostsNewerThan`, `search`, `searchType`, `searchLimit`, `addParentData`.
- `resultsType` covers posts, details, comments, reels, and mentions. Comments require a post or reel URL.
- The readme describes the tool as an unofficial Instagram API and says it needs no OAuth. That is the publisher's description, not Meta's permission.

### YouTube Data API v3

Google Cloud project, API enablement, key, API restriction, and remaining quota: **NOT VERIFIED**.

Endpoint and quota reference for a later Phase 0D, from Google pages fetched 29 November 2026:

- Overview: <https://developers.google.com/youtube/v3/getting-started>
- Quota table: <https://developers.google.com/youtube/v3/determine_quota_cost>
- `channels.list`: `GET https://www.googleapis.com/youtube/v3/channels` — published cost 1 unit.
- `videos.list`: `GET https://www.googleapis.com/youtube/v3/videos` — published cost 1 unit. The method page says an `id` lookup is capped at 1,000 videos in the result set.
- `playlistItems.list`: `GET https://www.googleapis.com/youtube/v3/playlistItems` — published cost 1 unit. `maxResults` up to 50.
- `search.list`: `GET https://www.googleapis.com/youtube/v3/search` — the quota page fetched today says this method has its own bucket of 100 calls per day and each call costs 1. This is the published table on the verification date. Older documentation described a 100-unit search cost. The project quota in Cloud Console controls the real limit and was not opened.
- Default allocation stated on the same page: 100 `search.list` calls, 100 `videos.insert` calls, and 10,000 units per day for other endpoints. Quota resets at midnight Pacific Time.
- `commentThreads.list` is listed at 1 unit. Comment collection stays off until approval.

No channel or video request was sent.

### Gemini Flash

Cloud project, billing account, and chosen model id: **NOT VERIFIED**. `UGC_GEMINI_MODEL` is empty on purpose. Several Flash model ids are published. This phase does not pick one.

Official pages fetched 29 November 2026:

- Additional terms, effective 23 March 2026: <https://ai.google.dev/gemini-api/terms>
- Pricing, page marked last updated 2026-10-30 UTC: <https://ai.google.dev/gemini-api/docs/pricing>
- Video understanding: <https://ai.google.dev/gemini-api/docs/video-understanding>
- Batch API: <https://ai.google.dev/gemini-api/docs/batch-api>
- Model pages linked from pricing, including `gemini-3-flash-preview` and `gemini-2.5-flash`. The pricing page also lists `gemini-3.8-flash`.

Published paid prices on that pricing page, per 1 million tokens, standard tier:

| Model id on the page | Input | Output |
| --- | --- | --- |
| `gemini-2.5-flash` | `$0.30` text/image/video; `$1.00` audio | see the pricing page for the output row |
| `gemini-3-flash-preview` | `$0.50` text/image/video; `$1.00` audio | see the pricing page |
| `gemini-3.8-flash` | `$0.75` through 31 December 2026, then `$1.50` from 1 January 2027 | `$3.75` through 31 December 2026, then `$7.50` from 1 January 2027, including thinking tokens |

Batch API, same pages: asynchronous, target turnaround 24 hours, priced at 50% of the standard interactive price, same modalities as the non-batch API for models that list Batch support. Structured output is documented by setting a JSON response schema on each batch request. `UGC_GEMINI_BATCH_ENABLED` stays `false` until Phase 0E measures a real job. Compatibility was read from docs. It was not executed.

Video input methods on the video-understanding page:

| Method | Published limit |
| --- | --- |
| File API | 20 GB paid / 2 GB free; recommended above 100 MB or 10 minutes |
| Cloud Storage registration | 2 GB per file |
| Inline data | under 100 MB; short, one-off clips |
| YouTube URL | public videos only |

That page also says free-tier YouTube video input is limited to 8 hours per day, paid tier has no length limit of that kind, and Gemini 2.5 and later accept up to 10 videos per request. File API processing is described as 1 frame per second and 1 kbps mono audio. Those rates can change.

`gemini-3-flash-preview` model page lists inputs as text, image, video, audio, and PDF, with a 1,048,576 input-token limit and a 65,536 output-token limit. Confirm the same fields on the exact model the owner selects. Structured output for that model was described as supported on the model page summary fetched with the pricing search. Re-check the chosen model's page before Phase 0E.

No inference request was sent.

## 5. Secure environment configuration

Existing convention, from Phase 0A and the name scan:

- Backend secrets live in untracked env files and, by design, in Vercel project settings.
- `server.js` loads `.env` through dotenv for local runs.
- Frontend only receives `VITE_*` values. UGC provider keys must not be added there.
- Cron routes already accept `GUIDEXPERT_CRON_SECRET` or `CRON_SECRET`.

The proposed UGC block in section 4 is documentation only. `.env.example` was not edited, so the dirty tree and the example file stay free of a half-applied config change.

## 6. Data-use capability matrix

Sources read on 29 November 2026:

- Apify General Terms: <https://docs.apify.com/legal/general-terms-and-conditions>
- Apify Acceptable Use Policy: <https://docs.apify.com/legal/acceptable-use-policy>
- Apify Actor Terms: <https://docs.apify.com/legal/actor-terms-and-conditions>
- YouTube API Services Developer Policies: <https://developers.google.com/youtube/terms/developer-policies>
- YouTube derived-metrics guide: <https://developers.google.com/youtube/terms/developer-policies-guide>
- Gemini API Additional Terms: <https://ai.google.dev/gemini-api/terms>
- Digital Personal Data Protection Act, 2023, MeitY PDF: <https://www.meity.gov.in/static/uploads/2024/02/Digital-Personal-Data-Protection-Act-2023.pdf>

### What those sources say

Apify General Terms section 6.2 says the customer may process only Customer Data the customer is authorized to access and that complies with law. Section 5.8 says the customer is responsible for the legality of Customer Data. Actor Terms section 2.2 limit use to legitimate purposes and to the creator's terms and applicable law. The Acceptable Use Policy prohibits activity that breaks law or third-party rights, and prohibits artificial interactions such as fake shares. The Actor pages describe public Instagram data without login. They do not cite a Meta license for commercial reuse. Meta's current platform terms were not fetched as a separate document in this pass, so Meta permission is **NOT VERIFIED**.

YouTube Developer Policies, section III.E.4, as fetched:

- Statistics retrieved as Non-Authorized Data must not be stored for more than 30 days. The subscriber-count example is explicit: storing it beyond 30 days requires the channel owner's authorization.
- Other Non-Authorized Data may be stored only as long as needed and not longer than 30 days, then deleted or refreshed.
- API Clients must not use API Data to create new or derived data or metrics.
- The additional derived-metrics policy applies only to audited developers who apply and are accepted. The guide says that if that permission is not approved, do not create derived metrics or store data beyond the base policy. The guide's visible update marker was 14 September 2026 UTC.

The approved product flags already keep derived YouTube analytics, extended history, and comment collection off. That matches the published base policy. It is not YouTube's approval of the product.

Gemini Additional Terms, effective 23 March 2026:

- Unpaid services: Google may use submitted content and responses to improve products, and human reviewers may read them. Do not send personal or confidential content on an unpaid project.
- Paid services, which include Gemini API calls made through a Cloud project with an active billing account: Google does not use prompts, system instructions, cached content, files, or responses to improve its products. Prompts and responses are logged for a limited time for abuse detection, security, and legal disclosures. The log duration is not stated as a number of days.
- The API is for professional or business use, and the user must be 18 or older. It must not be used for a service directed at people under 18.

DPDP Act section 3(c)(ii) says the Act does not apply to personal data made or caused to be made publicly available by the Data Principal, or by someone legally obliged to publish it. The illustration is a person who publishes their own data on social media. Section 2(t) defines personal data as data about an identifiable individual. Section 8 still places erasure, security, and processor-contract duties on a Data Fiduciary when the Act applies. Whether a creator profile, a third party's comment, a child's account, or a downloaded video falls inside the public-data exception is a legal question. This report does not decide it.

Public availability is not the same as unrestricted commercial use.

### Matrix

No row is `PERMITTED AND APPROVED`. No organizational or counsel approval was supplied.

| Platform | Capability | Data source | Technical availability | Permitted use | Retention requirement | Approval required | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Instagram | Profile statistics for a known public account | Primary or fallback Actor, `resultsType` details, `includeContacts` off | Documented by both Actor pages. Not executed | Apify requires the customer to be authorized. Meta permission not read | Not defined by an approved GuideXpert policy | Owner, and counsel on Meta and DPDP | REQUIRES APPROVAL |
| Instagram | Content discovery for known accounts: posts, reels, images, carousels | Actor URL mode, `directUrls` of approved profiles only | Documented. Not executed | Same | Same | Same | REQUIRES APPROVAL |
| Instagram | Media bytes or media URLs sent to an AI model | Actor output URLs, then a download or Gemini file input | Actor pages list media URLs. No downloader exists in the repo | Further processing is a separate use | Gemini paid logs exist for an unstated limited period | Owner and counsel before any media leaves Apify storage | BLOCKED |
| Instagram | AI genre classification | Gemini Flash on captions or media | Gemini docs describe text and video input. No model is selected | Unpaid Gemini terms allow product improvement on submitted content | Use a billed project or do not submit creator content | Billing confirmation plus counsel | BLOCKED |
| Instagram | Historical tracking beyond a short cache | Stored Actor rows | MongoDB can store them later. No collection exists | No approved retention schedule | Must be set before storage | Owner | REQUIRES APPROVAL |
| Instagram | Creator comparisons and rankings | Derived from stored metrics | Not built | Actor marketing text mentions competitor monitoring. That is not approval | Same as stored metrics | Owner and counsel | REQUIRES APPROVAL |
| Instagram | Comments and replies | Actor comment events | Documented and priced. Flag stays false | Third-party commenter data | Not approved | Owner and counsel | RESTRICTED |
| Instagram | Business contact fields | `includeContacts` on the primary Actor | Documented for paid Apify plans | Phone and email are personal data even when shown on a profile | Not approved | Owner and counsel | RESTRICTED |
| YouTube | Public channel and video metadata through Data API v3 | `channels.list`, `playlistItems.list`, `videos.list` | Official methods exist. Project quota unknown | API Client terms apply even to public data | Non-authorized data: delete or refresh within 30 days. Non-authorized statistics: not beyond 30 days | YouTube API compliance review, then owner | REQUIRES APPROVAL |
| YouTube | Content discovery through `search.list` | Data API search bucket | Published default is 100 calls/day in its own bucket | Same API terms | Same 30-day rule | Same, plus quota owner | REQUIRES APPROVAL |
| YouTube | Historical metric series | Repeated storage of view and subscriber counts | Technically possible later | Base policy forbids keeping non-authorized statistics past 30 days. The 36-month derived-metrics program requires an accepted audit | 30 days unless YouTube accepts the extra program | YouTube quota-extension approval | RESTRICTED |
| YouTube | Derived analytics, scores, rankings, comparisons | Calculated from API data | Flag `UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED` stays false | Developer policy III.E.4 prohibits derived metrics unless the extra program is approved | Not allowed on the base policy | YouTube approval | RESTRICTED |
| YouTube | Media processing and genre classification | Video file, or a public YouTube URL passed to Gemini | Gemini documents public YouTube URLs and file upload. Not executed | Using API Data to create a new classification is a derived use under the policy above | Gemini paid-log rule plus YouTube 30-day rule | YouTube approval and a billed Gemini project | BLOCKED |
| YouTube | Comment text | `commentThreads.list` | Method exists at 1 unit | Comment text is non-authorized content and third-party personal data | 30-day refresh or deletion if stored under the API policy | Owner and YouTube compliance | RESTRICTED |
| Gemini | Text or video classification of approved fixtures | Gemini API on a billed project | Documented for Flash models. Model id not chosen | Paid terms: content not used to improve Google products. Unpaid terms: content may be used to improve products | Abuse logs for a limited, unpublished period | Owner selects model and confirms billing | REQUIRES APPROVAL |
| Gemini | Batch classification | Batch API | Documented at 50% of standard price for models that list Batch. Not executed | Same paid-terms condition | Same | Phase 0E measurement after the model is chosen | NOT VERIFIED |
| Privacy | India DPDP compliance opinion | Statute section 3(c)(ii) and section 8 | Statute was read | Public posting by the Data Principal is outside the Act on the statute's text. Scope for comments, children, and downstream AI is unresolved | Erasure duties apply where the Act applies | Counsel and the organization's compliance owner | REQUIRES APPROVAL |

Live Actor runs, live YouTube collection, and live Gemini inference stay blocked. Engineering work before approval uses synthetic fixtures only. Creator OAuth, the Meta Graph API, and replacement providers were not added.

## 7. Access-control decision

Recorded for approval. Not implemented.

Phase 0A verified:

- `requireAdminSection` lets `isSuperAdmin === true` through every section gate.
- `utils/privilegedAccess.js` creates or promotes a privileged-phone user to `isSuperAdmin: true`.
- `ProtectedAdmin` checks only that a token exists. The API must enforce the section.

Proposed decision, pending the owner:

- UGC uses the existing GuideXpert admin principal and `ADMIN_JWT_SECRET`.
- A regular admin needs an explicit UGC section key in `sectionAccess`.
- Existing super-admin behavior, including privileged-phone promotion, stays as it is if the owner approves that bypass for UGC.
- Backend authorization is independent of sidebar visibility.

If the owner wants UGC hidden from current super admins, `requireAdminSection` cannot be reused unchanged. That would be a new decision. It was not made here.

**Approval obtained:** none.

## 8. Required test datasets

No account URLs, channel ids, labels, or provider results were invented. Collection has not started.

The owner fills these templates before any live feasibility test.

### Instagram accounts

Start with 10 approved public accounts. A later provider comparison can add accounts up to 50 per platform only after the 10-account pass and a separate spend approval.

| # | Profile URL | Language mix expected | Size band (owner-defined) | Content types to cover | Approved by | Date |
| --- | --- | --- | --- | --- | --- | --- |
| 1–10 | | Telugu, Hindi, English, or mixed | small or large | reel, image, carousel | | |

### YouTube channels

| # | Channel URL or channel id | Language mix expected | Size band | Content types to cover | Approved by | Date |
| --- | --- | --- | --- | --- | --- | --- |
| 1–10 | | Telugu, Hindi, English, or mixed | small or large | Shorts and longer videos | | |

### Genre benchmark

| Item | Requirement | Status |
| --- | --- | --- |
| Initial benchmark size | 100–200 videos chosen by the owner from the approved accounts | Empty. Not collected |
| Shared human-labeled subset | At least two reviewers label the same items | Reviewers not named |
| Label sheet columns | item id, platform, language, genre label by reviewer A, genre label by reviewer B, disagreement note | Template only |
| Synthetic fixtures | Use until rows above are approved and the matching capability is not BLOCKED | Allowed for code preparation later. Not a substitute for the live test |

Representative coverage requested by the plan: small and large creators; Telugu, Hindi, English, and mixed language; reels, Shorts, longer videos, images, and carousels where the provider supports them.

## 9. Testing budget

The figures below are the planning estimates supplied in the Phase 0B instruction. They are not measured spend and they were not approved in this session.

| Bucket | Planning estimate | This phase |
| --- | --- | --- |
| Apify | ₹2,680 / month | Not a testing authorization |
| YouTube Data API | ₹0 inside allocated quota | Quota itself is NOT VERIFIED |
| Gemini Flash | ₹7,582 / month | Not a testing authorization |
| Planning total | ₹10,262 / month | Estimate |
| Provisional monthly allocation | ₹13,000 / month | Not a development-test allowance |

Proposed Phase 0 test caps, for the owner to accept or replace. **None are approved.** They are deliberately smaller than the monthly planning allocation.

| Test | Proposed cap | Why this shape |
| --- | --- | --- |
| Apify primary, 10 approved profiles, details plus a small post sample, contacts and comments off | USD 15 | Published primary event prices are well below this for a 10-account sample. The cap stops an accidental large `resultsLimit` |
| Apify fallback, same 10 profiles, one comparison run, comments off | USD 15 | Fallback list price is higher per 1,000 results. Keep the run separate and small |
| Gemini, synthetic fixtures first, then a billed sample only after model id and billing are confirmed | USD 25 | Token cost depends on the chosen Flash model and on video length. Do not spend against an unselected model |
| YouTube | No quota-extension request. Stay inside the project's default quota. Proposed Phase 0 ceiling: 20 `search.list` calls and 500 units of the shared daily pool | Avoids consuming the published 100-search daily bucket or the 10,000-unit pool during development |

API expense incurred in Phase 0B: **zero**. No paid request was sent.

**BLOCKED:** explicit Phase 0 testing allowance.

## 10. Remaining manual actions and blockers

| # | Action | Blocks |
| --- | --- | --- |
| 1 | Git base and worktrees | Done on 30 November 2026. Production deploy SHA is still unverified |
| 2 | Confirm the Vercel production frontend and backend project, domain, and deployed SHA | Calling the Git base a production base |
| 3 | Export Atlas tier, connections, CPU, storage, database name, and last successful backup | Any claim of spare capacity |
| 4 | Export 7 days of cron duration and failures, and say whether unscheduled cron routes are externally triggered | UGC schedule choice |
| 5 | Confirm an Apify account, plan, balance, and that both Actor ids are visible. Store `APIFY_API_TOKEN` only in the backend secret store | Phase 0C |
| 6 | Confirm the Google Cloud project, YouTube Data API enabled, restricted `YOUTUBE_API_KEY`, and remaining quota | Phase 0D |
| 7 | Choose `UGC_GEMINI_MODEL`, confirm billing, and store `GEMINI_API_KEY` only in the backend secret store | Phase 0E |
| 8 | Counsel or compliance owner marks which matrix rows may become live tests | Any live collection or inference |
| 9 | Decide whether current super admins, including privileged-phone admins, may open UGC | Phase 2 permission design |
| 10 | Fill the 10 Instagram and 10 YouTube rows and name two genre reviewers | Feasibility samples |
| 11 | Approve a Phase 0 spend cap that is separate from the ₹13,000 monthly planning figure | Any paid call |

Until those are done, Phase 0C is not ready. Synthetic fixtures are the only safe input for later engineering preparation.

## Acceptance

| Criterion | Result |
| --- | --- |
| Git integration base confirmed by the owner | Yes for the GitHub `main` commits and the worktrees. Production deploy SHA is still not confirmed |
| Uncommitted work protected | Yes. Original backend status checksum unchanged. No stash, reset, or checkout switch |
| Production Vercel projects and deployed SHAs confirmed | No |
| Atlas capacity and backups documented from evidence | No |
| Cron workload documented from production measurements | No. Repository schedules are documented |
| Three API resources configured, or an approved scope limitation recorded | No. Local UGC keys are absent. No scope waiver was approved |
| Data-use permission established for authorized live tests | No live test is authorized |
| Test accounts and benchmark documented | Templates only. No approved accounts |
| Feasibility-testing budget explicitly approved | No |
| No paid calls, deploys, or application edits | Yes |
| This report created | Yes |

Phase 0B does not pass. The missing owner evidence and approvals are the reason.
