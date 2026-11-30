# Phase 1F.1 — Instagram integration failure diagnosis

Status: **DIAGNOSED**. The two Phase 1F Instagram submissions were rejected before an Actor run existed. The omitted `Content-Type` header is the confirmed request defect. No Actor run, YouTube request, or Gemini request was made in this phase. The existing executions and the unsettled $0.50 reservation were not changed.

Verification date: 30 November 2026.

## 1. Confirmed root cause

The validation transport serialized the Instagram body with `JSON.stringify` and did not set `Content-Type`. Node does not add that header for a string body. Both Phase 1F submissions used this transport, so both the profile request and the content request were sent without `Content-Type: application/json`.

The current Apify API rejects that omission before it creates a run. This phase called `POST /v2/acts/instagram-data-api~instagram-scraper/validate-input` with the profile body and no `Content-Type` header. The response was HTTP 400, error type `invalid-header`, message `Content-Type header must be "application/json"`. That call validates input. It does not start an Actor run.

The same two bodies were then validated with the header present. Both returned HTTP 200 and `valid: true`. The Actor input schema therefore accepts the Phase 1F JSON. The rejection is the missing header, not an invalid field.

This matches the Phase 1F records: both operations failed, neither received a provider run id, both finished in well under two seconds, and the account usage meter did not move by an Actor start charge. The original run responses were not stored, and this phase did not call `POST /runs` again. The header rule was reproduced on the documented input-validation endpoint of the same API.

## 2. Possible causes that remain unverified

- The original Phase 1F HTTP status was discarded by the adapter, so this phase cannot quote the exact body returned by those two `POST /runs` calls.
- The `User-Agent: GuideXpertUGC/<execution id>` header was added after Phase 0C. It was not removed, and it was not shown to be the rejection.
- `includeViews: true` is documented as a paid-plan option. It cannot explain the profile rejection, because the profile body does not send that field. The content body that includes it is schema-valid.
- No minimum `maxTotalChargeUsd` is published on the current primary price object. The $0.10 and $0.40 caps were not shown to be below a minimum.

## 3. Previous successful versus failed request comparison

Phase 0C's measured primary runs are `J9SYJkmYLB61BwgZh` and `XP0lHfo7t7lHzRlut`. The client that sent them is not in this worktree. The comparison uses the Phase 0C report for the successful request and the Phase 1F adapter plus transport for the failed request.

| Field | Phase 0C, measured | Phase 1F, rejected |
| --- | --- | --- |
| Actor | `instagram-data-api/instagram-scraper` | Same |
| Endpoint | A run was created | `POST /v2/acts/instagram-data-api~instagram-scraper/runs` |
| Authorization | Token accepted | `Authorization: Bearer` set by the transport. Value not printed |
| Content-Type | Not recorded | Omitted. The API requires `application/json` |
| `directUrls` | `https://www.instagram.com/___venkat.__.32/` | Same |
| `resultsType` | `details` for profile, `posts` for content | Same |
| `resultsLimit` | 1 and 5 | 1 and 5 |
| `includeViews` | Not set on the profile. `true` on the measured posts run | Omitted on profile. `true` on content |
| `includeContacts` | `false` | `false` |
| `includeNestedComments` | `false` | `false` |
| `includeRaw` | `false` | `false` |
| Memory | 256 MB | 256 MB |
| `maxItems` | 1 and 5 | 1 and 5 |
| `maxTotalChargeUsd` | $0.10 and $0.40 | $0.10 and $0.40 |
| Execution marker | Not sent | `User-Agent: GuideXpertUGC/<execution id>` |

The default Actor build read during this diagnosis is `1.0.108`, tag `latest`, default memory 256 MB. The account's Actor memory ceiling is 16 GB. Memory is not the rejection.

## 4. Current Actor input requirements

Read from build `1.0.108` on 30 November 2026. The schema requires no properties. These are the fields the validation request uses:

| Field | Schema | Current description |
| --- | --- | --- |
| `directUrls` | array | Profile, post, reel, hashtag, place, or sound links |
| `resultsType` | `posts`, `reels`, `details`, `comments`, `mentions`, `stories` | Same choice as Apify's Instagram Scraper |
| `resultsLimit` | integer | Count per link. Empty uses the Actor default |
| `includeViews` | boolean | View, save, share, and repost counts. Described as a paid-plan option. Same price either way |
| `includeContacts` | boolean | Business email, phone, and address with Details. Paid plans |
| `includeNestedComments` | boolean | Comment replies. Paid plans |
| `includeRaw` | boolean | Full Instagram object on the first 1,000 rows. No extra charge |

Pricing model is `PAY_PER_EVENT`, effective 4 November 2026. `minimalMaxTotalChargeUsd` is null. Free-tier event prices read from the Actor are start $0.0005, profile $0.000693, and post or reel $0.000308.

## 5. Free-plan feature restrictions

The current Actor page says profiles, post links, likes, comment counts, and timestamps are available on the free plan and are paid from included credit. Places, stories, mentions, and some searches are capped on the free plan. This request does not use those modes.

`includeViews`, `includeContacts`, and `includeNestedComments` are described as paid-plan options. The validation request sends the contact and nested-comment flags as `false`. It sends `includeViews: true` only for content.

Phase 0C already measured the practical result on this free account: carousel view fields were null, saves and shares were null, and one Reel still returned a primary view count of 14877. A missing view count must stay missing. It must not be replaced with likes, plays, or an estimate. This phase did not run the Actor again, so it did not produce a new view measurement.

The account remains on plan `FREE` from the Phase 1F preflight. This phase did not upgrade it.

## 6. Input validation results

No `POST /runs` call was made.

| Input | Content-Type | HTTP | Result |
| --- | --- | --- | --- |
| Profile body used in Phase 1F | omitted | 400 | `invalid-header`: Content-Type must be `application/json` |
| Profile body | `application/json` | 200 | `valid: true` |
| Content body, `includeViews: true` | `application/json` | 200 | `valid: true` |
| Content body, `includeViews: false` | `application/json` | 200 | `valid: true` |

Schema validity and plan eligibility are different. The schema accepts `includeViews: true` on this free account. The Actor documentation still says that option is for paid plans. Acceptance by the validator does not mean a free-plan run will return view, save, or share counts.

## 7. Structured error-handling improvements

A rejected HTTP response is no longer collapsed into `temporary_provider_failure`. The adapter keeps a structured error:

| Stored field | Meaning |
| --- | --- |
| `httpStatus` | HTTP status code |
| `providerErrorType` | Provider `error.type`, when it is a short token |
| `message` | Sanitized provider message. Bearer tokens and URLs are removed |
| `requestId` | `x-apify-request-id` or `x-request-id`, when it is a short token |
| `operation` | `instagram_profile` or `instagram_content` |
| `retryable` | True only for HTTP 429 and 5xx. The engine still does not resubmit |
| `submission` | `rejected` when an HTTP response was received. `ambiguous` when the request ended with no response |

Classification:

| Condition | Code |
| --- | --- |
| HTTP 401 or a token error type | `invalid_api_key` |
| HTTP 403 | `authorization_failure` |
| `invalid-input` | `invalid_input` |
| `invalid-header` or `invalid-request` | `invalid_request` |
| HTTP 402 or a plan, billing, or payment type | `plan_restriction` |
| Charge, budget, or insufficient-credit type | `budget_restriction` |
| HTTP 429 | `rate_limited` |
| HTTP 5xx | `temporary_provider_failure` |
| No HTTP response, including a timeout | Ambiguous submission. No run id. Charge stays unknown |

The validation transport now sets `Content-Type: application/json` when it sends a JSON body. YouTube reads do not send a body, so they do not gain that header.

## 8. Corrected proposed request

The JSON does not need a field change. The correction is the header that the failed transport omitted.

Profile:

```json
{
  "directUrls": ["https://www.instagram.com/___venkat.__.32/"],
  "resultsType": "details",
  "resultsLimit": 1,
  "includeContacts": false,
  "includeNestedComments": false,
  "includeRaw": false
}
```

Content:

```json
{
  "directUrls": ["https://www.instagram.com/___venkat.__.32/"],
  "resultsType": "posts",
  "resultsLimit": 5,
  "includeViews": true,
  "includeContacts": false,
  "includeNestedComments": false,
  "includeRaw": false
}
```

Both require `Content-Type: application/json`, `Authorization: Bearer`, query `maxItems` of 1 or 5, `memory=256`, and `maxTotalChargeUsd` of 0.10 or 0.40. `includeViews` stays true because Phase 0C used it and the schema accepts it. If the free plan returns null views, those fields stay missing.

This correction was checked offline. It was not submitted to `POST /runs`.

## 9. Tests executed and results

| Suite | Result |
| --- | --- |
| `test/ugcProviders.test.js` | 9 passed. Includes mocked 400, 401, 403, 402, 429, and 503 responses, with credential and URL redaction |
| `test/ugcLiveValidation.test.js` | 4 passed. The Instagram post now sends `Content-Type: application/json` |
| `test/ugcDurableExecution.test.js` | 21 passed. Includes the next-day unknown-charge block |

No test connected to Atlas or called a provider. `npm test` was not run because it loads the application `.env`.

## 10. Existing execution and budget status

Read again from `mongodb://127.0.0.1:27018/ugc_validation`. Nothing was written.

| Execution | Operation | Status | Run id | Reserved | Actual | Charge |
| --- | --- | --- | --- | ---: | --- | --- |
| `6b0d9c7f6485dc04190f76d1` | `instagram_profile` | `failed` | none | $0.10 | null | `unknown` |
| `6b0d9c7f6485dc04190f76d5` | `instagram_content` | `failed` | none | $0.40 | null | `unknown` |

Budget day `2026-11-30` for `instagram-data-api/instagram-scraper` still has reserved $0.50, settled $0, both execution ids unsettled, and `spendingRestricted: false`.

The confirmed gap was that `failed` is outside the active-operation index. A new idempotency key on the next UTC day could have started another paid submission while the charge was still unknown. `createExecution` now refuses the same account and operation when an earlier row is `failed` or `cancelled`, the charge is `unknown`, and the budget status is `reserved` or `unsettled`. The refusal happens before insert and before a provider call. A queued reservation is not treated as this block, so an idempotent retry of an in-progress row still returns the original row. `timed_out` remains blocked by the active-operation index.

## 11. Exact prerequisites for one controlled Instagram retry

Do not run it from this diagnosis.

1. A separate owner approval for one profile submission and one content submission, still within free credit and the existing $0.10 and $0.40 caps.
2. The corrected transport, which now sends `Content-Type: application/json`.
3. A disposition of the current unknown $0.50 hold that does not set the actual charge to zero and does not delete the two failed rows. While those rows stay `failed`, `unknown`, and `unsettled`, the new guard refuses another profile or content execution for that account, including a new idempotency key and including the next UTC day.
4. Confirmation that the Apify account is still on the free plan, is not paying, and still has at least $0.50 of included credit above the unresolved hold.
5. No YouTube call and no Gemini call in that retry.

## 12. Manual actions required from the owner

1. Decide whether the unknown $0.50 hold can be accepted without treating it as zero. This phase does not settle it.
2. Approve or refuse one later Instagram retry after that decision. Approval in this document is not that approval.
3. Expect Reel view counts to be conditional on the free plan. Do not pay for an upgrade from this result. Saves, shares, and reposts were already null on the free plan in Phase 0C.

No `.env` value, feature flag, cron job, frontend screen, or production deployment was changed. The local validation database is still running.
