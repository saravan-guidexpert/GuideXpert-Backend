# Phase 1C — Offline provider adapters

Status: **CONDITIONAL PASS**. Instagram and YouTube adapters and stable-identity reconciliation pass against fixtures and a disposable database. Live provider validation was not run. This is not production-ready.

Verification date: 30 November 2026.

No Apify, YouTube, or Gemini request was sent. No production or Atlas database was opened. No route, admin control, or frontend file was added. `UGC_PROVIDER_EXECUTION_ENABLED` was documented as `false` in `.env.example` and was not added to `.env`. Existing UGC flags remain `false`. `UGC_GEMINI_MODEL` remains `gemini-3.6-flash`. Phase 0E remains blocked.

## 1. Executive summary

The backend can now turn a mocked Instagram Actor response or a mocked YouTube Data API response into a provider-independent profile or content record, and it can store one verified platform account id on an existing creator account. The public record distinguishes a real zero from a missing, hidden, or unsupported value. Views stay separate from plays. Comment bodies and signed media URLs are dropped.

Nothing in this phase can start those calls. A live transport is refused unless `UGC_ENABLED` and `UGC_PROVIDER_EXECUTION_ENABLED` are both exactly `true`, and the provider factories still refuse to build that transport. Phase 1D has to add a durable run record and a poller before any admin request is allowed to call a provider.

## 2. Architecture

Provider I/O is an injected `request` function. Tests pass a fake function and never construct the live transport. The adapters call the Phase 0 normalizers instead of copying their metric, timestamp, deduplication, and error rules.

| Piece | Role |
| --- | --- |
| `services/ugc/providers/shared/execution.js` | Fail-closed live-transport gate |
| `services/ugc/providers/instagram/adapter.js` | Primary Actor submit, status, and dataset steps |
| `services/ugc/providers/youtube/adapter.js` | Channel resolution, uploads page, and video batch |
| `services/ugc/normalizers/` | Public field contract over the existing normalizers |
| `services/ugc/identity/reconcile.js` | One verified id, or a structured conflict and no write |

Raw Actor and Data API bodies stay inside the adapter. The public result carries `platform`, `provider`, a stable id when present, `retrievedAt`, normalized fields, pagination, per-field availability, and warnings.

## 3. Files

Created:

- `services/ugc/providers/shared/errors.js`
- `services/ugc/providers/shared/execution.js`
- `services/ugc/providers/instagram/adapter.js`
- `services/ugc/providers/youtube/adapter.js`
- `services/ugc/normalizers/contract.js`
- `services/ugc/normalizers/instagram.js`
- `services/ugc/normalizers/youtube.js`
- `services/ugc/identity/reconcile.js`
- `test/ugcProviders.test.js`
- `test/ugcIdentityReconcile.test.js`
- `docs/ugc/PHASE_01C_PROVIDER_ADAPTERS.md`

Modified: `.env.example` only, to document `UGC_PROVIDER_EXECUTION_ENABLED=false`.

Not modified: feasibility normalizers and their tests, Gemini code, `.env`, routes, frontend, and the original application checkouts.

## 4. Instagram adapter

The only Actor that can be constructed is `instagram-data-api/instagram-scraper`. Passing `apify/instagram-scraper` throws `fallback_disabled` before any request. No function submits that fallback Actor.

Operations are separate: `submitRun`, `getRun`, and `getDatasetItems`. Dataset items are read only after `SUCCEEDED`. A client timeout after submit returns `ambiguous_submission`, does not resubmit, and leaves `actualChargedUsd` null.

Profile input uses `directUrls`, `resultsType: "details"`, `resultsLimit: 1`, and contacts, nested comments, and raw off. Content uses `resultsType: "posts"`, a caller limit from 1 to 5, and `includeViews: true`. The older feasibility helper still sets `includeViews: false`; it was left unchanged.

Each run sends `maxItems` equal to the requested count, `memory: 256`, and a required `maxTotalChargeUsd` greater than 0 and at most 1. A missing or larger cap is `budget_restriction`.

Settled free-tier estimate, kept separate from any reported charge: `$0.0005` start plus `$0.000693` per profile, or `$0.0005` plus `$0.000308` per post. A failed or ambiguous run is not recorded as `$0`.

A collaborator item keeps its `ownerId`. It is marked collaborator-owned when that id differs from the tracked account. A returned `0` stays `0`. Null stays null.

## 5. YouTube adapter

Data API v3 only. Resolution uses the existing `parseChannelUrl` result: `forHandle`, `id`, and `forUsername`. `/c/...` and every other shape return `unresolved` and do not call the API. There is no `search.list` and no guessed channel id. The adapter source does not contain `search.list`.

Retrieval is `channels.list` with `snippet,statistics,contentDetails`, then `playlistItems.list` on the uploads playlist, then `videos.list` in batches of at most 50. A playlist video that is absent from `videos.list` stays missing. Duplicate playlist ids collapse before the video request and are also passed through `dedupeVideos`. Hidden subscriber counts stay hidden. Shorts stay `unsupported` through the existing Shorts field. Duration is preserved separately.

The key is not accepted as a query parameter. The live factory does not run, so no request URL is built with a key. Quota uses `documentedQuota`. `projectQuota` stays `unverified`. One channel page is 1 shared unit. One uploads page plus one video batch is 2. A full channel metadata pass is 3. The daily project quota is not assumed to be 10,000.

## 6. Normalized contract

Availability is `present`, `missing`, `hidden`, `unsupported`, or `zero`. A numeric zero with a present source value becomes `zero` and keeps the value `0`. Hidden and unsupported stay distinct. An invalid source value becomes `missing` rather than a fabricated number.

Instagram ids are strings. YouTube channel and video ids stay strings. Timestamps come from the existing UTC normalizers. The public content record has no `videoUrl` and no comment body. Comment counts remain.

## 7. Identity reconciliation

`reconcileResolvedIdentity` accepts a mocked provider result and the existing creator and account models. It re-reads both records before writing. It writes nothing when the creator or account is archived, the profile URL changed after the attempt started, or a verified id differs from the new id.

A matching verified id on another account, including an archived account, is `identity_conflict`. Creators are not merged and accounts are not moved. The successful write sets `platformAccountId` to a string and `identityStatus` to `verified` on that one account. A duplicate-key `11000` from the partial unique index becomes the same conflict. The client cannot supply the verified id through an HTTP route; no such route was added.

## 8. Errors and cost

Provider errors use a code, a short message, `retryable: false`, and an optional Retry-After value. Codes covered here include `provider_execution_disabled`, `invalid_configuration`, `invalid_api_key`, `authorization_failure`, `quota_exhausted`, `rate_limited`, `account_not_found`, `invalid_provider_response`, `temporary_provider_failure`, `network_timeout`, `ambiguous_submission`, `budget_restriction`, `fallback_disabled`, and the identity conflicts above. Paid and ambiguous operations are not retried. Messages do not include credentials, request URLs, or stack traces for the caller.

There is no durable budget ledger. Estimated and actual Instagram charges are separate fields. YouTube cost is documented shared units, with `projectQuota: "unverified"`.

## 9. Data use

Fixtures contain public-shaped metadata only. Comment text and signed media URLs are removed before the public record is returned. No content collection, metric snapshot, or classification record is written. Identity tests use `MongoMemoryServer` and do not open Atlas.

## 10. Tests

| Suite | Result |
| --- | --- |
| `test/ugcProviders.test.js` | 8 passed |
| `test/ugcIdentityReconcile.test.js` | 4 passed |
| Instagram, YouTube, and Gemini feasibility | 29 passed |
| `test/ugcAdminFoundation.test.js` | 6 passed |
| `test/ugcProfileUrl.test.js` | 3 passed |
| `test/ugcCreatorManagement.test.js` | 9 passed |

Provider tests cover profile and content normalization, views versus plays, collaborator ownership, discarded comments, Actor states, charge caps, fallback refusal, YouTube handle, channel id, username, unresolved `/c/`, hidden subscribers, playlist paging, duplicate and missing videos, zero versus missing, Shorts unknown, quota, and the absence of `search.list` in the adapter source. Identity tests cover conflict, archive, stale URL, mismatch, and concurrent duplicate-key handling. Flag and credential tests make zero calls to a fake network.

The WhatsApp suite was not run. No test contacted Atlas, Apify, YouTube, or Gemini. No frontend file changed, so the frontend build was not required.

## 11. Mock versus live

Every passing provider assertion used an injected fake. That does not prove the live Actor or Data API still returns these shapes. The live factories throw before constructing `fetch`.

## 12. Proposed live validation

Not executed. A later approval could run:

- One primary Instagram profile for `https://www.instagram.com/___venkat.__.32/`, `maxItems` 1, estimated `$0.001193`.
- One primary posts run for the same profile, `maxItems` 5, estimated `$0.002040`.
- Combined estimate about `$0.0033`, with small `maxTotalChargeUsd` caps. Phase 0C used `$0.10` and `$0.40`; those remain the previously measured caps, not a new spend approval.
- One YouTube `channels.list` plus one uploads page plus one video batch for the already tested public channel `https://www.youtube.com/@adityamusic`: 3 documented shared units and `$0`.
- No fallback Actor and no Gemini call.

Phase 1D should persist the run id and poll `getRun` outside the admin HTTP request before any of those calls are wired to a button.

## 13. Blockers

Live validation is pending. `UGC_ENABLED` and `UGC_PROVIDER_EXECUTION_ENABLED` remain off. The super-admin section bypass from Phase 1A still means live activation needs a separate owner decision. Phase 0E is still blocked. Atlas indexes for the creator collections are still not applied. No durable run record exists yet, so an ambiguous Apify timeout cannot be reconciled after the process exits.

## 14. Verdict

Conditional pass for offline adapters and mocked identity reconciliation. Live integration was not validated. Do not enable the flags, do not call the providers, and do not start Phase 1D until that work is explicitly requested.
