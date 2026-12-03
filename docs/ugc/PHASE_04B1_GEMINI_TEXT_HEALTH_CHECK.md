# Phase 4B.1 — Controlled Gemini Text Inference Health Check

Status: **EXECUTED ONCE, BLOCKED.** The authorized request returned HTTP 503. It was not retried.

Date: 2 December 2026. The owner approved one text request and accepted the existing $0.025821 reservation. Additional out-of-pocket expenditure is ₹0. `UGC_CLASSIFICATION_ENABLED` remains `false`. `.env` was not modified. The execution lock was not deleted.

## 1. Script

`scripts/ugcGeminiHealthCheck.js` is a local one-shot. It reuses the Phase 4A taxonomy, evidence builder, system prompt `ugc-genre-prompt-1`, and `validateClassification`. Provider errors go through `classifyProviderError` and `sanitizeError`. Usage, when a response exists, goes through `reconcileUsage`. `classifyEvidence` is unchanged and still refuses a live provider.

The script defaults to dry-run. A live call also requires this exact approval token:

`phase-4b1-gemini-3.6-flash-text-once`

Before that call it checks:

- `UGC_GEMINI_MODEL` is `gemini-3.6-flash`
- `GEMINI_API_KEY` ends in `k7WQ`
- `UGC_CLASSIFICATION_ENABLED` is `false`

The full key is never printed. A mismatch returns `configuration_rejected` and does not call Gemini. Missing or wrong approval returns `approval_required` and does not call Gemini.

The first live attempt claims `.ugc-validation/gemini-text-health-4b1.json` with an exclusive create. That directory is gitignored. A second live run finds the file and returns `duplicate_execution` without another request. A timeout is stored as `ambiguous` and is not repeated. The script makes no database writes.

The preserved planning ledger is copied into the report and is not cleared:

- Reserved: $0.025821
- Remaining: $0.974179
- `actualBilledUsd`: null

A new attempt, if one is later sent, is recorded only in that local lock file. `actualBilledUsd` stays null. The paid-list estimate is separate from billing evidence. The owner-verified free tier expects an additional billed amount of ₹0. That verification is not an invoice.

## 2. Exact prepared request

`POST https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent`

- One text generation
- Thinking level `MINIMAL`
- Maximum output tokens 512
- Deadline 45 seconds
- `responseMimeType` `application/json` and `responseJsonSchema` for the Phase 4A fields
- No tools and no Google Search grounding
- No retry and no fallback model
- No media and no URLs

The system text is the existing versioned classification prompt. The synthetic evidence is metadata only. The caption is:

`A person explains how a for-loop works and writes three lines of Python on a whiteboard.`

The evidence builder needs a content identity, so the request uses the synthetic id `synthetic-health-4b1` on YouTube. That id is not a creator account.

The expected classification, which is not hardcoded as the model output, is primary `technology_ai`, secondary `education_learning`, presentation style `tutorial`, and an evidence reference of `caption`. A valid response that differs is reported with `expectation.matched` false.

HTTP 503, HTTP 429, a timeout, an empty body, invalid JSON, or an invalid classification stops the script. The lock remains, so the same attempt is not sent again.

## 3. Safety checks

| Check | Result before a request |
| --- | --- |
| Wrong model | `model_not_approved` |
| Wrong key suffix | `api_key_suffix_not_approved` |
| Classification flag not `false` | `classification_flag_not_disabled` |
| `--execute` without the approval token | `approval_required` |
| Lock file already present | `duplicate_execution` |
| Deadline with no HTTP status | `timeout`, submission `ambiguous` |

## 4. Offline test results

`node --test test/ugcGeminiHealthCheck.test.js`: 9 passed, 0 failed. The tests cover dry-run, model rejection, suffix rejection, missing approval, duplicate execution, a mocked timeout, a valid response, an unexpected genre, HTTP 503, HTTP 429, empty text, and invalid JSON. The mock transport is not a Gemini call.

`node --test test/ugcClassification.test.js`: 13 passed, 0 failed. Live classification remains refused.

A local dry-run against the existing `.env` returned `ok=true`, model `gemini-3.6-flash`, key suffix `k7WQ`, classification flag `false`, and `executed=false`. The output did not contain the API key, and the lock file was not created.

## 5. Required owner approval

Do not run the live command until the owner accepts both of these:

1. The request in section 2, on `gemini-3.6-flash`, one time, with no retry.
2. The existing unresolved exposure: $0.025821 reserved, $0.974179 remaining, and `actualBilledUsd` null, including the two `generateContent` timeouts that have no HTTP status.

The free-tier confirmation from Google AI Studio is already recorded for project `GuideXpert-UGC-Free-Testing`. This script does not activate billing.

## 6. Exact execution command

From `GuideXpert-Backend-ugc`, the owner authorized and the script ran once:

```bash
node scripts/ugcGeminiHealthCheck.js --execute --approve phase-4b1-gemini-3.6-flash-text-once
```

Before the call, configuration checks passed for model `gemini-3.6-flash`, key suffix `k7WQ`, and `UGC_CLASSIFICATION_ENABLED=false`. The lock file did not exist. The approval token matched.

## 7. Live result

Verdict: **BLOCKED.** One request was sent. The provider returned HTTP 503 `UNAVAILABLE` after 33,608 ms. The body said this model is currently experiencing high demand. No classification text, finish reason, model version, or usage metadata was returned. The script stopped. The lock remains `stopped`, so the same attempt cannot be sent again.

| Item | Result |
| --- | --- |
| HTTP status | 503 |
| Latency | 33,608 ms |
| Model identifier returned | None. The request model was `gemini-3.6-flash` |
| Classification response | None |
| Primary and secondary genres | None |
| Structured validation | Not reached |
| Expected versus actual | Not reached. Expected primary `technology_ai`, secondary `education_learning`, style `tutorial` |
| Input, output, thinking, and total tokens | None |
| Finish reason | None |
| Usage metadata | None |
| Estimated cost | null. `actualBilledUsd` null. Free-tier expectation remains ₹0. Published HTTP 5xx policy says the request is not billed, and that policy is not an invoice |
| Lock | `.ugc-validation/gemini-text-health-4b1.json`, status `stopped`, started `2026-12-02T12:28:16.520Z` |
| Provider error | `temporary_failure`, type `UNAVAILABLE`, retryable false |

The preserved ledger is unchanged: reserved $0.025821, remaining $0.974179, historical `actualBilledUsd` null. This 503 was not added to that ledger. Phase 4B.2 was not started.
