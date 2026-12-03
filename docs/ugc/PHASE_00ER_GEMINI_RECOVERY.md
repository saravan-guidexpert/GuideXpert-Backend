# Phase 0E-R — Gemini recovery on a dedicated free-tier project

Status: **BLOCKED**. The one approved text health check returned HTTP 503. No video was sent, and no usage was reconciled.

Verification date: 30 November 2026.

Workspace: `/Users/venkatesh/Guidexpert/GuideXpert-Backend-ugc` on `feat/ugc-intelligence-platform`. No Phase 1A or Phase 1B application file was edited. No production database, deployment, push, or UGC flag was changed. The API key is not written here. Phase 1C was not started.

## 1. New project configuration

The owner named the Google Cloud project `GuideXpert-UGC-Free-Testing` and reported that Google AI Studio shows Free tier for it. The model metadata response and the health-check response did not include a project id, billing tier, or quota balance. This experiment does not independently verify project ownership or free-tier eligibility.

| Check | Result |
| --- | --- |
| `GEMINI_API_KEY` | Present in the gitignored `.env`. `.gitignore` line 20 is `.env*` |
| Process environment | `GEMINI_API_KEY` was not set in the shell. The diagnostic could not inherit an older process value |
| Key used | The value read from `.env` for this run, sent only in the `x-goog-api-key` header. The header file was deleted after the call |
| `UGC_GEMINI_MODEL` | `gemini-3.6-flash` |
| Activation flags | `UGC_ENABLED`, `UGC_LIVE_SYNC_ENABLED`, `UGC_CLASSIFICATION_ENABLED`, `UGC_GEMINI_BATCH_ENABLED`, `UGC_FULL_MEDIA_PROCESSING_ENABLED`, `UGC_PROVIDER_FALLBACK_ENABLED`, `UGC_YOUTUBE_DERIVED_ANALYTICS_ENABLED`, `UGC_EXTENDED_HISTORY_ENABLED`, and `UGC_COMMENT_COLLECTION_ENABLED` are false |

Official pages read on 30 November 2026:

- Model: <https://ai.google.dev/gemini-api/docs/models/gemini-3.6-flash>
- Interactions: <https://ai.google.dev/gemini-api/docs/interactions>
- Video: <https://ai.google.dev/gemini-api/docs/video-understanding>
- Structured output: <https://ai.google.dev/gemini-api/docs/interactions/structured-output>
- Thinking: <https://ai.google.dev/gemini-api/docs/thinking>
- Rate limits: <https://ai.google.dev/gemini-api/docs/rate-limits>

The model page lists text, image, video, audio, and PDF input, text output, structured outputs, and thinking. Paid input is $0.75 per million tokens through 31 December 2026, then $1.50. Paid output, including thinking tokens, is $3.75, then $7.50. The free-tier column lists both as free of charge. Free-tier content may be used to improve Google's products. Paid-tier content is not.

`gemini-3.6-flash` thinking is on by default at `medium`. Supported levels are `minimal`, `low`, `medium`, and `high`. The Interactions API reports usage as `total_input_tokens`, `total_output_tokens`, `total_thought_tokens`, `total_tool_use_tokens`, and `total_tokens`. A completed example treats `total_tokens` as the sum of those four parts. `total_output_tokens` does not already include thought tokens. `total_cached_tokens` is a subset of the prompt, not an extra addend.

Video input is documented for this model. Inline video is for requests under about 20 MB. Static sampling defaults to 1 frame per second. Low resolution is documented at about 66 tokens per frame and about 100 tokens per second including audio. The Interactions video block accepts `resolution`. This run did not send a video, so that field was not measured.

The rate-limits page says free-tier limits are viewed in AI Studio and are not guaranteed. It does not publish a numeric requests-per-minute or requests-per-day figure for `gemini-3.6-flash`. Those limits remain unverified. Billing was not enabled. No credits were purchased.

## 2. API key authentication

`GET https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash` with the file key returned HTTP 200 in 0.208 seconds. DNS 0.007695 s, connect 0.029973 s, TLS 0.060213 s, first byte 0.207922 s. That is acceptance of the key for model metadata. It is not a generation and it does not name the project or the tier.

The response headers that were inspected did not contain a tier, quota, billing, or project field.

## 3. Model availability

| Field | Value |
| --- | --- |
| Name | `models/gemini-3.6-flash` |
| Display name | Gemini 3.6 Flash |
| Version field | `3.6-flash-07-2026` |
| Input token limit | 1,048,576 |
| Output token limit | 65,536 |
| Methods on the model resource | `generateContent`, `countTokens`, `createCachedContent`, `batchGenerateContent` |

The Interactions guide lists `gemini-3.6-flash` as a supported model id. The model resource does not list Interactions as a separate method. The health check reached the Interactions endpoint and returned a high-demand error for that model id, which is not a 404. The model was not switched.

## 4. Text generation

One `curl` call, not retried:

`POST https://generativelanguage.googleapis.com/v1beta/interactions`

Body: model `gemini-3.6-flash`, input `Reply with the single word pong.`, `store` false, `generation_config.thinking_level` `minimal`, `generation_config.max_output_tokens` 64, `generation_config.tool_choice` `none`. No Google Search tool. Timeout 60 seconds. `curl` exit 0.

| Timing | Seconds |
| --- | --- |
| DNS | 0.004621 |
| TCP connect | 0.028926 |
| TLS | 0.059936 |
| Time to first byte | 5.386565 |
| Total | 5.387317 |

HTTP status: **503**. Response header `retry-after: 30`. Body, 172 bytes:

```json
{"error":{"message":"gemini-3.6-flash is currently experiencing high demand, spikes in demand are usually temporary. Please try again later.","code":"service_unavailable"}}
```

There is no interaction id, interaction status, output text, or `usage` object. Usage was not reconciled. The synthetic video section was not run.

## 5. Synthetic video classification

**Not run.** The text health check failed. The 20-second algebra fixture was not rebuilt. No file was uploaded. No Instagram or YouTube media was sent.

The fixture design, unchanged from Phase 0E, remains the intended ground truth if a later approved call is allowed: primary genre Education, on-screen text `ALGEBRA LESSON`, `2 + 2 = 4`, and `SUBJECT: EDUCATION`, spoken English algebra line, and a misleading cooking caption that asks for Technology. That expected genre is not a model result.

## 6. Structured output validation

No classification JSON was returned. The local validator was not given a live payload. Schema validity and audiovisual evidence are both unmeasured.

## 7. Visual and audio evidence

None from the model. No frames or speech were submitted.

## 8. Token usage and latency

Model metadata latency is in section 2. The health-check latency is in section 4. Token counts for this project are absent. The earlier `countTokens` result of 8, from the previous key, is not a measurement on `GuideXpert-UGC-Free-Testing`.

## 9. Expenditure

No billing account was enabled and no credits were purchased.

Historical project ledger, preserved and not increased by this run:

| Item | Amount |
| --- | --- |
| Original reservation cap | $1 |
| Outstanding reservations | $0.025821 |
| Remaining allowance | $0.974179 |

Those reservations are not an invoice and are not actual expenditure.

New project, recorded separately:

| Item | Result |
| --- | --- |
| Measured tokens | None |
| HTTP 503 usage object | Absent |
| `actualBilledUsd` | null |
| Hypothetical paid-tier allowance for an 8-token prompt and a 64-token output cap, at $0.75 and $3.75 per million | $0.000246 |
| Free-tier list price for the same tokens | $0 on the published free-tier column |

The 8-token prompt size is the earlier tokenizer result for the same sentence, not a new `countTokens` call. The published billing page says HTTP 5xx input, output, and thinking tokens are not billed, while the request still counts against quota. That is published policy. No invoice or AI Studio usage line for this project was read. The hypothetical paid figure is planning math. It is not a charge.

## 10. Tests

| Suite | Result |
| --- | --- |
| `feasibility/gemini/feasibility.test.js` | 10 passed |
| `feasibility/instagram/normalize.test.js` | 9 passed |
| `feasibility/youtube/normalize.test.js` | 10 passed |

These tests do not call Gemini. Temporary request and response files under `/tmp/ugc-0er-*` were deleted. No remote Gemini file existed to delete. Nothing matching `/tmp/ugc-0e-*` was left by this run.

`git status` after the experiment shows the existing Phase 1A and Phase 1B files and these two documents. No application source was edited for this recovery.

## 11. Outstanding limitations

- Live text generation on `gemini-3.6-flash` is still blocked by high demand. One new-project call did not change that.
- Video understanding, structured classification, and the cooking-caption check remain untested.
- Free-tier status is the owner's AI Studio report. The API responses did not confirm it.
- Numeric free-tier rate limits for this model were not on the rate-limits page and were not read from AI Studio.
- A 503 still consumes quota under the published policy. The remaining quota was not displayed.
- Super-admin and creator-management work from Phase 1A and 1B is unchanged and is not a classification result.
- Instagram and YouTube media are still not approved for Gemini.

## 12. Verdict

**BLOCKED**

Text generation failed. The video classification was not started. A conditional pass requires a completed text response, one schema-valid synthetic classification, audiovisual evidence for Education, and recorded token usage. None of those exist for this project.

Do not retry this call, switch models, enable billing, or start Phase 1C from this result. Another text health check needs a separate approval. Continue to the synthetic video only after a completed text response whose Interactions `usage` fields add up.
