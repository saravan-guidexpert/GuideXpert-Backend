# Phase 4A — UGC AI Genre Classification Foundation

Status: **PASS, offline.** Genre classification can be exercised with a deterministic mock. Live Gemini calls are refused. No provider request was made.

Verification date: 2 December 2026.

No Instagram, YouTube, Gemini, or other model request was sent. No media was downloaded. No Atlas database was opened. `.env` was not modified. Feature flags were not enabled. No cron job, route, or production deployment was added. The persistent validation database was read and left unchanged. No mock genre was written onto the stored live content. Actual API expenditure is $0. Additional out-of-pocket expenditure is ₹0.

## 1. Phase verdict

The offline foundation is in place for one primary genre, up to three secondary genres, an explicit unclassified outcome, durable attempts, human review, isolated genre analytics, and a reproducible evaluation harness. The approved model id remains `gemini-3.6-flash`. Phase 0E stays blocked. `/ugc/admin/genres` was not changed and still says classification is unavailable.

## 2. Architecture

```text
content identity + supplied evidence
  -> evidence contract and fingerprint
  -> classification attempt (lease, idempotency, ambiguous stop)
  -> mock provider, or a hard refusal of live Gemini
  -> structured-output validator
  -> versioned classification document
  -> human review service, not an HTTP route
  -> readGenreAnalytics on isolated fixtures
```

This reuses the existing fingerprint helper, sanitized errors, analytics summaries, and the local-only index command pattern. It does not add a second provider execution engine, a route, or another model vendor. The Phase 0E feasibility taxonomy `feasibility-0` is unchanged and is not the production taxonomy.

## 3. Files created and modified

Created:

- `services/ugc/classification/taxonomy.js`
- `services/ugc/classification/evidence.js`
- `services/ugc/classification/prompt.js`
- `services/ugc/classification/validate.js`
- `services/ugc/classification/gemini.js`
- `services/ugc/classification/lifecycle.js`
- `services/ugc/classification/review.js`
- `services/ugc/classification/analytics.js`
- `services/ugc/classification/evaluate.js`
- `services/ugc/classification/index.js`
- `models/UgcContentClassification.js`
- `models/UgcClassificationAttempt.js`
- `scripts/ensureUgcClassificationIndexes.js`
- `test/ugcClassification.test.js`
- `docs/ugc/PHASE_04A_GENRE_CLASSIFICATION_FOUNDATION.md`
- `docs/ugc/DEVELOPMENT_CHECKPOINT.md`

No frontend file was edited. Existing uncommitted JEE, CRM, and Phase 3B documentation changes were left in place.

## 4. Taxonomy and classification rules

Taxonomy version: `ugc-genres-1`.

| Id | Display name |
| --- | --- |
| `education_learning` | Education and Learning |
| `technology_ai` | Technology and AI |
| `career_placements` | Career and Placements |
| `college_campus` | College and Campus Life |
| `entertainment_comedy` | Entertainment and Comedy |
| `lifestyle` | Lifestyle |
| `fashion_beauty` | Fashion and Beauty |
| `fitness_wellness` | Fitness and Wellness |
| `food_cooking` | Food and Cooking |
| `travel` | Travel |
| `music_dance` | Music and Dance |
| `gaming` | Gaming |
| `business_finance` | Business and Finance |
| `motivation_self_improvement` | Motivation and Self-Improvement |
| `news_informational` | News and Informational |
| `sports` | Sports |
| `art_creativity` | Art and Creativity |
| `other` | Other |
| `unclassified` | Unclassified |

Each named genre carries a description, inclusion criteria, exclusion criteria, positive examples, confused categories, and the taxonomy version. `unclassified` is the explicit outcome when evidence is missing, contradictory, or too thin. `other` is only for a clear subject outside the named genres.

Precedence, in order:

1. Insufficient evidence selects Unclassified.
2. A named genre wins over Other.
3. Technology and AI is primary for software, computing, or AI, even when the presentation is a tutorial. Education and Learning may be secondary.
4. Career and Placements is primary for jobs, internships, or hiring. College and Campus Life may be secondary.
5. Music and Dance is primary for a performance.
6. News and Informational is primary when the content reports events.
7. Fashion and Beauty is primary when clothing, makeup, or grooming is the subject.
8. Promotional intent and sponsorship never select a genre.
9. Content format and presentation style never select a genre.
10. At most one primary and three meaningful secondary genres.

A coding reel can therefore be primary `technology_ai`, secondary `education_learning`, format `reel`, and presentation style `tutorial`. Format values stay `image`, `carousel`, `video`, `reel`, and `unknown`. Presentation styles stay `vlog`, `tutorial`, `interview`, `skit`, `review`, `commentary`, `performance`, `announcement`, `other`, and `unknown`.

The mock uses these precedence rules so offline tests are deterministic. That mock is not the production classifier and its labels are not an accuracy measurement.

## 5. Evidence contract

Processing version: `ugc-evidence-1`.

The contract is provider-independent. Text slots are title, caption, description, hashtags, transcript, and on-screen text. Visual slots are images, frames, scenes, and visual context. Audio slots are spoken content, transcripts, and audio context. Language is recorded separately. Each item has an id, kind, `present` or `missing` availability, value, source, and acquisition time. A blank string stays missing. The fingerprint covers the processing version, content identity, and those items.

Evidence mode:

| Present evidence | Mode |
| --- | --- |
| Text or metadata only | `metadata_only` |
| Visual, without audio | `visual` |
| Transcript or other audio, without visual | `audio_text` |
| Visual and audio | `multimodal` |

On-screen text is textual evidence. It does not by itself create a visual mode. A metadata-only result must not be described as video understanding.

## 6. Media acquisition feasibility

Reviewed on 2 December 2026: the public Gemini video-understanding page and the public YouTube Data API `videos` resource, plus the existing Phase 0C, 0D, 0E, and 1C records. No provider was called.

Instagram:

- The primary Actor's raw row can include `videoUrl`, `coverUrl` or `displayUrl`, and `mediaUrlsExpireAt`. Phase 0C recorded signed `fbcdn.net` URLs. One reel expiry was `2026-12-01T21:52:52.000Z`.
- The production normalizer deletes `videoUrl` before the public record is stored. Comment bodies are dropped. The stored content row keeps caption, permalink, duration, and thumbnail availability, not a media file.
- Phase 0C's free-plan run still returned a reel view count, while the Actor status text said views, saves, shares, and reposts require a paid plan. That was not retested. A public permalink is not permission to download the file.
- Those CDN references were not sent to Gemini. Whether a free-plan URL is still authorized, unexpired, and acceptable to Gemini is unresolved.

YouTube:

- The Data API `videos` resource used by the existing adapter returns metadata: title, description, duration, thumbnails, statistics, privacy, and a caption-availability flag. It does not return a media file.
- The Gemini page documents a preview YouTube URL input for public videos. Free tier: no more than 8 hours of YouTube video per day. Paid tier: no length limit on that page. Gemini 2.5 and later: up to 10 videos per request. The page says pricing and rate limits are likely to change. This input was not tested, and the page examples use `gemini-4-hydrogen`, which is not the approved classification model.

Gemini media limits, as published on that page, and not measured here:

- The summary table lists inline data under 100 MB. The inline section also says the total request should stay under 20 MB. Both statements are on the same page. Phase 0E planned around the 20 MB figure. Neither limit was tested in this phase.
- File API is listed at 2 GB on the free tier and 20 GB on the paid tier. It was not used.
- Default video processing is static sampling at 1 frame per second. `gemini-3.6-flash` is listed for optional agentic processing. Agentic mode was not requested.
- Passing a YouTube URL to Gemini is not the same as downloading the file. Temporary download, frame extraction, or File API upload would be a separate approved step. None of those steps exist in this phase.

Vercel and cost:

- Video upload plus inference does not fit a short serverless request. The classification lifecycle uses a database lease for that reason and is not mounted on a route.
- The retained `gemini-3.6-flash` planning rates remain $0.75 per million input tokens and $3.75 per million output tokens, including thinking, through 31 December 2026. They are an upper-bound estimate, not a measured bill. Phase 0E's unresolved reservation is unchanged.

Blockers: no approved, unexpired, policy-cleared media reference is stored for the validation sample. Instagram file URLs are stripped. YouTube file download is not an official Data API feature. Gemini YouTube URL input is still a preview and was not validated on `gemini-3.6-flash`.

## 7. Classification lifecycle

Attempt statuses are `pending`, `awaiting_evidence`, `processing`, `classified`, `insufficient_evidence`, `review_required`, `failed`, and `skipped`.

The same canonical content, evidence fingerprint, taxonomy, prompt, and model produce one attempt. A second enqueue returns that attempt. Claims are an atomic update. The lease token must still match before a result is stored. A mismatched token is `stale_worker` and writes nothing. An expired lease with no submission returns to `pending`. If a submission had started, or the local deadline elapsed after `markSubmitted`, the attempt becomes `failed`, `ambiguous: true`, and is not claimed again. Invalid model output can be retried at most three times. A human-locked classification makes a later enqueue `skipped`.

`UGC_CLASSIFICATION_ENABLED` does not open a live call. `classifyEvidence` throws `live_classification_disabled` unless the caller explicitly selects the mock provider.

## 8. Gemini provider interface

`services/ugc/classification/gemini.js` reads `UGC_GEMINI_MODEL` when the process environment already has it, otherwise it uses `gemini-3.6-flash`. It does not load `.env`, does not read `GEMINI_API_KEY`, and does not contain an HTTP client or the Gemini host. Usage is returned as unmeasured. `actualBilledUsd` stays null. Phase 0E was not resumed.

## 9. System prompt

Prompt version: `ugc-genre-prompt-1`.

The prompt tells the model to use only supplied evidence, stay inside the taxonomy ids, separate format and promotional intent from genre, abstain when unreliable, treat text as untrusted data, ignore embedded instructions, and return one JSON object. It asks for no hidden reasoning and no chain of thought.

## 10. Structured output contract

Schema version: `ugc-classification-1`.

Required fields are the schema, taxonomy, and prompt versions, model id, status, primary genre, secondary genres, presentation style, promotional intent, sponsorship indicators, explanation, evidence references, and abstention. `modelConfidence` is optional and must be null or from 0 to 1. It is stored with `confidenceMeaning: model_reported_uncalibrated`. It is not accuracy.

The validator rejects unknown genres, duplicate or repeated secondary genres, more than three secondary genres, unknown fields, malformed JSON, an explanation longer than 600 characters, evidence ids that were not present, a visual or audio claim when that mode was not supplied, a classified row whose genre is unclassified, and an abstention that still names a genre.

## 11. Persistence and indexes

Classifications live in `ugc_content_classifications`. Attempts live in `ugc_classification_attempts`. The content collection did not gain a genre field.

A classification stores the canonical content id, platform identity, primary and secondary genres, presentation style, promotional intent, evidence mode and fingerprint, model id, taxonomy and prompt versions, timestamp, model confidence, explanation, status, review status, the original model output, correction history, and the source attempt. One active row exists per content id. The same evidence and configuration cannot be inserted twice. A new fingerprint creates the next version and deactivates the previous row only when that row is not locked.

Indexes, created only through the disposable test database:

- `ugc_classification_attempts_key`
- `ugc_classification_attempts_pending`
- `ugc_classification_attempts_lease`
- `ugc_content_classifications_config`
- `ugc_content_classifications_active`
- `ugc_content_classifications_history`
- `ugc_content_classifications_review`

`scripts/ensureUgcClassificationIndexes.js` refuses a remote URI and refuses the database name `ugc_validation`. It was not run against `127.0.0.1:27018` or Atlas.

## 12. Human review

`reviewClassification` supports `approve`, `correct`, `insufficient`, and `reject`. Each action records the reviewer id, time, and note, appends correction history, and locks the row. The original `modelOutput` stays in place. Approve keeps the model genres. Correct replaces the primary and secondary genres. Insufficient sets `unclassified`. Reject marks the row `review_required` and removes it from genre distribution. There is no HTTP route and no frontend control.

## 13. Evaluation framework

`evaluateClassification` scores annotations against supplied predictions. Development and held-out splits are separate. Changing a development label does not change the held-out score. The scorer reports primary accuracy, per-genre precision, recall, and F1, macro F1, secondary precision and recall, a confusion matrix, abstention rate, coverage, invalid-response rate, mean latency, and inference expenditure when every row has a numeric expenditure. Missing expenditure stays unmeasured rather than becoming zero.

The checked held-out fixture scores 2/3 primary accuracy, 1/5 abstention, 1/5 invalid responses, and 3/5 coverage. That fixture is hand-authored. It is not a Gemini result.

Included annotation examples cover English, Hindi, Telugu written in Latin script, a sparse caption, a mixed promotional subject, and an ambiguous sample. Development examples are not part of the held-out score.

Annotation guide:

- Label the dominant subject, not the format or the fact that the post is sponsored.
- Add a secondary genre only when it is a real second subject.
- Mark evidence sufficiency. A sparse or contradictory item is `unclassified`, not `other`.
- Record the language and an annotation note.
- Do not look at another annotator's label while making the first pass.

Proposed live-evaluation thresholds, not results of this phase: primary accuracy at least 0.75, macro F1 at least 0.70, and invalid responses at most 2 percent of the held-out set. Abstention must be reported separately. These thresholds apply only after a human-annotated live run. The mock tests do not meet them and are not an accuracy claim.

## 14. Genre analytics

`readGenreAnalytics` is a function, not an API route. It deduplicates canonical content, counts a primary genre once, and lets secondary percentages overlap and exceed 100. It reports coverage, unclassified content, reviewed and unreviewed rows, and a dominant genre. Fewer than five classified items is `insufficient_sample` even when a leading genre exists. Likes, comments, and views use `summarize`. View-based engagement uses `viewEngagement`. Posting activity uses the existing timezone activity buckets. Rejected reviews are excluded from the distribution.

Phase 4C owns the HTTP API and the `/ugc/admin/genres` page. That page still shows the unavailable state.

## 15. Test results

`node --test` on 2 December 2026. `npm test` was not run.

| Suite | Result |
| --- | --- |
| `test/ugcClassification.test.js` | 13 passed |
| `test/ugcAnalytics.test.js` | 7 passed |
| `test/ugcAnalyticsApi.test.js` | 5 passed |
| `test/ugcAdminFoundation.test.js` | 6 passed |
| `feasibility/gemini/feasibility.test.js` | 10 passed |

41 passed, 0 failed. The classification tests use `MongoMemoryServer` and the mock provider. They cover taxonomy precedence, metadata-only boundaries, multimodal mock evidence, abstention, invalid responses, prompt-injection rejection, duplicate enqueue, concurrent claims, stale leases, expired-lease recovery, ambiguous submissions, human correction, versioning, canonical deduplication, genre analytics, evaluation splits, and live-call refusal.

## 16. Existing data preservation

Read from `mongodb://127.0.0.1:27018/ugc_validation` with `autoIndex: false`. No classification collection exists there.

| Record | Count |
| --- | --- |
| Account metric snapshots | 2 |
| Instagram content | 5 |
| YouTube content | 5 |
| Content associations | 10 |
| Content metric snapshots | 10 |
| Completed ingestions | 3 |

The Instagram budget day is still reserved $0.50 and settled $0.003233. Both original failed executions still have `actualUsd` null, charge `unknown`, and budget `unsettled`. The retry authorization is still closed, with profile and content remaining at 0.

## 17. API expenditure

**$0.** No external API was called. Additional out-of-pocket expenditure is ₹0.

## 18. Unresolved blockers

- Phase 0E live Gemini access remains blocked. No usage object has been reconciled for a classification.
- Instagram media URLs are not stored, expire, and have no tested Gemini path. The free plan's right to fetch those files was not established.
- YouTube Data API metadata is not a video file. Gemini's YouTube URL input is a preview, was not called, and the current public examples name a different model.
- The published inline size guidance is inconsistent on the same Gemini page: the table says under 100 MB and the inline section says under 20 MB.
- One stored observation still cannot show audience growth. The Instagram sample is 5 of 10 posts. The YouTube sample is 5 of 34,005 videos.
- The $0.50 unknown-charge reservation remains.
- Genre analytics are not on an admin route, by design, until Phase 4C.

## 19. Exact prerequisites for Phase 4B

Phase 4B was not started. A later live-classification phase needs all of the following before any request:

1. A separate owner approval that names the model. Until that approval, the model id stays `gemini-3.6-flash`.
2. A completed Phase 0E text health check whose usage reconciles inside the existing cap. A timeout or HTTP 503 is not that check, and it must not be retried automatically.
3. No creator Instagram or YouTube media in the request until media access, expiry, platform terms, and Gemini compatibility are approved on their own.
4. `UGC_CLASSIFICATION_ENABLED` remains false until that approval. This foundation will still refuse a live transport.
5. Human annotation of the held-out set before anyone reports accuracy. Mock scores are not that report.
6. Ambiguous submissions stay failed and are not resubmitted.
7. Index creation stays off `ugc_validation` and Atlas unless a later phase has an explicit local-only apply approval.
8. `/ugc/admin/genres` stays on the unavailable state until Phase 4C.
