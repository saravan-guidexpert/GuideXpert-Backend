# Phase 1F — Controlled live provider validation

Status: **FAIL**. YouTube metadata was collected live. Both Instagram submissions were rejected before Apify returned a run id. Their charges remain unknown, and the $0.50 reservation is still held. The command was not repeated.

Verification date: 30 November 2026.

The live command ran once against `mongodb://127.0.0.1:27018/ugc_validation`. It made 5 provider requests: 2 rejected Instagram run submissions and 3 YouTube metadata reads. No Gemini request was sent. No Atlas connection was opened. `.env` was not modified. `UGC_ENABLED` remains false in the application environment. Additional out-of-pocket expenditure is **$0 / ₹0**.

The YouTube numbers below are from this live call. They are not the Phase 1E dry-run values. The dry run left every field `not_collected` in a disposable database. Those rows are not in `ugc_validation`.

## 1. Phase verdict

The combined validation did not pass.

| Operation | Result |
| --- | --- |
| Instagram profile | `failed`. No run id. Charge unknown. $0.10 remains reserved |
| Instagram content | `failed`. No run id. Charge unknown. $0.40 remains reserved |
| YouTube metadata | `succeeded`. Channel id matched. 5 videos normalized. 3 documented quota units |

Identity reconciliation ran only for the succeeded YouTube execution. The Instagram account is still `pending_verification`.

## 2. Preflight verification results

Checked before the live command:

| Check | Result |
| --- | --- |
| Local database | Connected to `127.0.0.1`, database `ugc_validation` |
| Required indexes | 11 present, `missing: []`, including unique and partial filters |
| Unresolved executions | 0 |
| Spending reservations | 0 |
| Apify credential | Present in `.env`. Value not printed |
| YouTube credential | Present in `.env`. Value not printed |
| Transport | `test/ugcLiveValidation.test.js` passed, 4 tests. Unauthorized transport, `search.list`, the fallback Actor, and a query API key are rejected before `fetch` |
| Dry run | `node scripts/ugcLiveValidation.js` exited 0. `externalRequests: 0`. Disposable database. All fields `not_collected` |

The live process received only the approval variables named in Phase 1E, the local validation URI, and the two provider credentials. It did not load the rest of `.env` and did not inherit the configured application database URI. After the process exited, `.env` still has `UGC_ENABLED` false, provider execution disabled, no validation authorization, and a non-local configured database URI.

## 3. Free-credit and billing verification

Read from `GET /v2/users/me`, `/users/me/limits`, and `/users/me/usage/monthly` before any Actor submission. This was an account read, not an Actor run.

| Field | Value |
| --- | --- |
| Plan | `FREE` |
| `isPaying` | `false` |
| Monthly base price | $0 |
| Included credits | $5 |
| `maxMonthlyUsageUsd` | $5, equal to the included credits |
| Usage before the submissions | $0.021093792 |
| Remaining included credit | $4.978906 |
| Cycle | 2 November 2026 00:00 UTC through 1 December 2026 23:59 UTC |

Paid overage is closed on this account: the usage ceiling equals the included credit and the account is not paying. The Actor `maxTotalChargeUsd` cap was still sent, but it was not treated as the billing control. The account plan is the control.

YouTube quota was not read again from Google Cloud by this process. The owner had already verified a daily quota of 10,000 units and previously observed consumption of 3 units. The planned pass uses 3 units. No extra YouTube probe was sent.

After the rejected Instagram submissions, a second limits read showed monthly usage of $0.021095439. The meter moved by about $0.000001647. No Actor run id exists, so this delta is not an Actor `usageTotalUsd`. It is not recorded as the execution charge, and it is not treated as proof that the charge was zero.

## 4. Actual API requests executed

`externalRequests: 5`.

| Request | Count | Result |
| --- | --- | --- |
| `POST /v2/acts/instagram-data-api~instagram-scraper/runs` | 2 | Rejected. No run id |
| `GET /youtube/v3/channels` | 1 | Accepted |
| `GET /youtube/v3/playlistItems` | 1 | Accepted |
| `GET /youtube/v3/videos` | 1 | Accepted |

No fallback Actor, no `search.list`, no second metadata pass, no video download, no comment-body request, and no automatic resubmission. Account reads of Apify limits are not included in the 5.

## 5. Instagram profile validation

Not collected. This is a live failure, not a mocked profile.

| Field | Availability |
| --- | --- |
| Platform account id | `not_collected` |
| Username | `not_collected` |
| Display name | `not_collected` |
| Followers | `not_collected` |
| Following | `not_collected` |
| Total posts | `not_collected` |

Execution `6b0d9c7f6485dc04190f76d1`, idempotency key `validation-instagram-profile`. Status `failed`. Provider run id `null`. Error code `temporary_provider_failure`. Message: `The provider did not accept the run.` Duration 1,260 ms. The adapter stores that message for every non-authentication HTTP rejection and does not keep the HTTP status or Apify error body. The previously observed id `44314487500` was not confirmed or replaced by this run.

## 6. Instagram content validation

Not collected. No posts, reels, likes, comment counts, views, plays, timestamps, content types, or collaborator flags were returned.

Execution `6b0d9c7f6485dc04190f76d5`, idempotency key `validation-instagram-content`. Status `failed`. Provider run id `null`. The same sanitized error. Requested item limit 5. Duration 270 ms. No content field was stored as zero. Missing and zero cannot be distinguished because the provider returned no items.

## 7. YouTube channel validation

Live result for `https://www.youtube.com/@adityamusic`.

| Field | Received | Availability |
| --- | --- | --- |
| Channel id | `UCNApqoVYJbYSrni4YsbXzyQ` | `present`. Matches the expected id |
| Channel name | `Aditya Music` | `present` |
| Description | Present. Opening text: "Aditya Music, a popular Telugu music label." | `present` |
| Subscribers | 37100000 | `present` |
| Subscribers hidden | `false` | `present` |
| Video count | 34005 | `present` |
| Total channel views | 41486344812 | `present` |

The description is the normalized public text. No media URL is included here.

## 8. YouTube video metadata validation

One uploads page, 5 videos. `contentType` is `unsupported` on every item. None of these rows is classified as a Short.

| Video id | Likes | Comments | Views | Published | Duration seconds |
| --- | ---: | --- | ---: | --- | ---: |
| `yYE-2GsehjQ` | 172, present | 3, present | 6114, present | `2026-11-30T13:23:07.000Z` | 242 |
| `pI9BrrQ5S2w` | 72, present | 0, **zero** | 2540, present | `2026-11-30T13:00:19.000Z` | 36 |
| `DD0bJZsUym4` | 268, present | 1, present | 13216, present | `2026-11-30T12:00:09.000Z` | 55 |
| `mgYU5gI2488` | 133, present | 0, **zero** | 7045, present | `2026-11-30T11:00:40.000Z` | 37 |
| `nSU3ez_wD-g` | 335, present | 1, present | 21915, present | `2026-11-30T10:03:29.000Z` | 48 |

A comment count of 0 is stored as availability `zero`, not as missing. No like count or view count was zero or missing in this page. Duration is present for all five. Shorts classification was not inferred from duration.

The stored page-quota object says `sharedUnits: 2` and `searchCalls: 0`. That object is the uploads page only. The execution ledger adds the channel read and records 3 units. See section 13.

## 9. Field-by-field availability report

Instagram profile and content: every required field is `not_collected`.

YouTube channel: channel id, name, description, subscribers, hidden flag, video count, and total views are `present`.

YouTube videos: id, likes, views, publish time, and duration are `present` for all five. Comments are `present` for three and `zero` for two. Content type is `unsupported` for all five.

## 10. Identity reconciliation results

| Account | Outcome | Stored id | Status |
| --- | --- | --- | --- |
| YouTube `@adityamusic` | `reconciled` | `UCNApqoVYJbYSrni4YsbXzyQ` | `verified` |
| Instagram `___venkat.__.32` | `not_run` | none | `pending_verification` |

YouTube reconciliation wrote the id only after it matched the expected channel id. Instagram reconciliation did not run because the profile execution has no normalized id.

## 11. Execution records and statuses

All three rows are in the local `ugc_validation` database. They were not deleted.

| Execution | Operation | Status | Run id | Budget | Charge |
| --- | --- | --- | --- | --- | --- |
| `6b0d9c7f6485dc04190f76d1` | `instagram_profile` | `failed` | none | `unsettled` | `unknown` |
| `6b0d9c7f6485dc04190f76d5` | `instagram_content` | `failed` | none | `unsettled` | `unknown` |
| `6b0d9c7f6485dc04190f76d9` | `youtube_metadata` | `succeeded` | none | `settled` | `known` |

`settlementPending` is false on all three. The Instagram rows are terminal, so `submitExecution` will not submit them again. Their idempotency keys already exist. A later create with the same key returns the existing row. A different idempotency key is not blocked by the active-operation index, because `failed` is outside that partial index. No such key was created.

Budget day `2026-11-30`:

| Provider | Reserved | Settled | Unsettled executions | Quota consumed | Spending restricted |
| --- | ---: | ---: | --- | ---: | --- |
| `instagram-data-api/instagram-scraper` | $0.50 | $0 | both Instagram ids | 0 | false |
| `youtube-data-api-v3` | $0 | $0 | none | 3 | false |

The local database was left running.

## 12. Estimated, reserved and actual Apify usage

| Operation | Estimated | Reserved | Actual | Charge state |
| --- | ---: | ---: | ---: | --- |
| Profile | $0.001193 | $0.10 | null | `unknown` |
| Content | $0.002040 | $0.40 | null | `unknown` |
| Combined | $0.003233 | $0.50 | null | unknown |

No `usageTotalUsd` was returned. The $0.50 hold stays on the Instagram budget day. It was not released and it was not set to zero.

## 13. YouTube quota consumption

The execution records `consumedQuotaUnits: 3` and `reservedQuotaUnits: 3`. That is one `channels.list`, one `playlistItems.list`, and one `videos.list`. `searchCalls` is 0. Dollar actual is $0 and is a known zero.

The execution field `quotaProject` is the string `unverified`. The engine writes that label on this path. It does not retract the owner's console verification from section 3. This process cannot see the project's remaining quota after the call.

## 14. Additional out-of-pocket expenditure

**$0. ₹0.**

The account remained on the free plan with the usage ceiling equal to included credit. The usage meter is still about $0.021 of $5. No credit purchase, billing change, or subscription upgrade was made.

## 15. Errors and outstanding blockers

- Both Instagram submissions failed with `temporary_provider_failure`: `The provider did not accept the run.` The HTTP status and provider error body were not stored.
- No Instagram run id is available to inspect in Apify.
- Instagram actual charges are unknown. The $0.50 reservation must stay until an owner accepts a later settlement. It must not be zeroed from the small account-meter delta.
- Profile id, username, follower counts, posts, and content metrics were not measured in this phase.
- Apify `meta.userAgent` adoption was not tested, because no run object was returned.
- A new idempotency key could reserve again on a later UTC day. That must not be done to bypass this failure.
- YouTube project remaining quota was not re-read from Google Cloud after the 3-unit pass.
- Phase 0E remains blocked.

## 16. Security and existing application impact

The approval flags existed only in the one validation process. The application `.env` was not changed. Normal application startup still cannot authorize live execution. The application factories were not wired and were not called. No cron job, admin route, frontend change, or production deploy was added. Credentials were not printed. The report contains no raw provider body and no media URL. The database connection was the local validation URI only.

## 17. Recommended next phase

Do not start another development phase and do not run `--live` again.

The next owner decision is the rejected Instagram input. The runner needs to retain the HTTP status before any new submission is considered. Until that reason is known, do not create a new idempotency key and do not release the unsettled $0.50 reservation. YouTube metadata for this channel can stand as the live sample from this phase.
