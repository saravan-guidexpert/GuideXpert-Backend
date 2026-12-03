# Phase 7 — Content intelligence

Updated: 3 December 2026 (detailed content intelligence extension).

Verdict: **ONE APPROVED CAPTION BATCH**. Each canonical content item gets one classification attempt. The stored result is reused for later metric collections, caption changes, model changes, and other influencer associations. Unidentified, invalid, and uncertain results go to human review. The operational adapter is OpenAI `gpt-6-luna`. Automatic classification stays disabled. Live Gemini generation was not attempted. The last Gemini generation attempt remains the stopped Phase 4B.1 call, HTTP 503. No real-world accuracy percentage is claimed.

Detailed content intelligence (future submissions only): prompt bumped to `ugc-genre-prompt-2`; taxonomy stays `ugc-genres-1`; schema id stays `ugc-classification-1` with additive optional fields (`contentTitle`, `detailedGenre`, `contentSummary`, `contentIntent`, `languages`, `keyTakeaways`, `evidenceCoverage`). `versionBumpPlan` remains `reclassifyExisting: false` / `scanned: 0`. The five stored Instagram rows were not reopened.

Production stays disabled. `UGC_CLASSIFICATION_ENABLED` stays false. The approved batch wrote five canonical rows to `ugc_validation` and sent one OpenAI request. Recurring classification was not enabled. Real local multimedia preparation was later validated with synthetic media only. No additional paid OpenAI, Apify, Gemini, or YouTube call was made.

## What Phase 4A already provided

These pieces were reused and not renamed:

- Taxonomy `ugc-genres-1` and schema `ugc-classification-1` in `services/ugc/classification/taxonomy.js`.
- Prompt history `ugc-genre-prompt-1`; current prepared prompt is `ugc-genre-prompt-2` in `services/ugc/classification/prompt.js` (instruction bump only; schema id unchanged).
- Output validator in `services/ugc/classification/validate.js`.
- Evidence builder and fingerprint in `services/ugc/classification/evidence.js`.
- Mock-only adapter in `services/ugc/classification/gemini.js`. `classifyEvidence` still throws `live_classification_disabled` unless the provider is `mock`. The adapter has no HTTP client.
- Attempt leases, idempotent enqueue, and `processAttempt` in `services/ugc/classification/lifecycle.js`. The durable key is now the canonical content id.
- Human review actions in `services/ugc/classification/review.js`, including mark unclassified.
- The OpenAI request builder in `services/ugc/classification/openai.js`. It prepares one Responses API body and throws `live_classification_disabled` before any network call.
- Canonical genre reads in `services/ugc/classification/analytics.js`.
- `evaluateClassification` in `services/ugc/classification/evaluate.js`.

The taxonomy was not changed. Comedy remains `entertainment_comedy`. Marketing remains promotional intent, not a genre. Schema and taxonomy ids stay unbumped. The prompt id was later bumped to `ugc-genre-prompt-2` for richer grounded title/summary/takeaway/intent instructions; existing rows keep their original prompt provenance and are not reclassified.

## What this phase added

Identity is the canonical content record only. The attempt key is `content:<contentId>`. A unique index on `contentId` makes the claim atomic. Evidence fingerprint, taxonomy version, prompt version, model id, influencer association, metric snapshot, and collection time are provenance. They do not authorize another model request. A collaborative post has one content id and therefore one classification. If a stored classification or attempt already exists, enqueue returns it and does not call a provider.

Optional fields were added to the existing schema. Older payloads still validate. The fields include `topics`, `contentFormat`, `language`, `languages` (0–4; dual-read with singular `language`), `keywords`, `evidenceTypes`, `confidenceIndicator` (`insufficient`, `low`, `moderate`, `high`, or null), `missingEvidence`, `reviewRequired`, `contentTitle` (max 100), `detailedGenre` (max 100; specialization of primary, not a free taxonomy), `contentSummary` (max 800), `contentIntent` (`educational` | `entertainment` | `informational` | `mixed` | `unknown`, separate from `promotionalIntent`), `keyTakeaways` (0–5 × 120), and `evidenceCoverage` (caption/frames/slides/transcript/audio booleans + note). OpenAI strict schema still lists every property as required on new model outputs; local OPTIONAL keeps old rows readable. `confidenceIndicator` is not a probability. `modelConfidence` stays optional and uncalibrated. Topics and keywords reject sensitive personal attributes. A metadata-only explanation that claims the model watched video, listened to audio, or saw frames is rejected as `unsupported_modality_claim`.

Evidence processing version stays `ugc-evidence-1`. The fingerprint covers processing version, content identity, and each item's id, kind, availability, and value. Likes, comments, views, plays, followers, subscribers, and collection timestamps are stripped before fingerprinting. A metric-only update does not create a new classification.

`assessEvidence` refuses to call a model when no text, visual, or audio item is present, and when the only text is thinner than 12 characters and no visual or audio item is present. Those cases store `insufficient_evidence`, set `reviewRequired`, and name the missing transcript, image, or spoken evidence. `prepareMediaAcquisition` and `prepareTranscriptAcquisition` return `available: false` and `downloads: false`. `processAttempt` refuses if either interface ever reports that a download or fetch is available. No video is downloaded and no transcript service is called.

Public states are `not_classified`, `queued`, `processing`, `classified`, `review_required`, `human_verified`, `human_unclassified`, `provider_failed`, `submission_unknown`, and `budget_blocked`. `provider_unavailable` remains the never-submitted disabled-provider state. A budget block or provider-unavailable row that has not started submission can still be claimed for its first request. After submission is marked, a timeout, crash, or unknown outcome becomes `submission_unknown` and is not submitted again. Invalid output is stored for human review and is not retried. Automatic retries and provider fallback are off. `store: false` is set on the prepared OpenAI request. That setting is not a guarantee of zero provider retention.

`runClassificationPass` caps a pass at 4 attempts, defaults to 2, recovers expired leases first, and counts a provider call only for the mock provider when evidence is sufficient. Any provider other than `mock` marks pending attempts `provider_unavailable`, or `budget_blocked` when admission is blocked, and sends nothing.

`noteIngestedContent` runs after a successful Instagram persist. It only enqueues. YouTube content is not submitted. A duplicate fingerprint does not create a second classification. Synchronization HTTP handlers do not classify. The automatic pass and the ingest hook still refuse the Mongoose connection named `ugc_validation`. The approved caption batch passes an explicit write flag. Human review can save on that operational database and does not call a provider.

Human review can approve the stored suggestion, correct the primary and secondary genres, mark the item unclassified, or reject it. On `correct`, optional intelligence edits are also accepted: `detailedGenre`, `contentTitle`, `contentSummary`, `topics`, `contentFormat`, `contentIntent`, and `languages`. Edits persist on classification fields; original `modelOutput` stays intact; corrections append an intelligence audit object. A missing reviewer is rejected. Approve and correct become `human_verified`. Mark unclassified becomes `human_unclassified`. Those rows stay locked against an automatic pass. A later person can change one through the same audited action, and that action does not call OpenAI. The page is `/ugc/admin/genres/review` (same `GenreWorkspace` component as `/genres`, path-mode focused on queue+edit). A reported confidence below 0.85 sends a classified result to review. Confidence is not used alone and is not a calibrated probability.

Analytics read stored rows only:

- Account, creator, and content analytics attach coverage or a classification object. A missing classification returns the real reason, including `not_classified`.
- `compareSubjects` adds shared genres, distinct genres, coverage, and comparable genre performance. The comparable block has no winner. `rankings.overall` stays unsupported. There is no Gemini narrative and no combined unique audience. The comparison query still rejects a `genre` parameter.
- `GET /api/admin/ugc/analytics/genres`, `GET /analytics/genres/queue`, `POST /analytics/genres/review`, and `GET /analytics/discovery` sit behind the existing UGC admin gate. They fail closed when UGC is off. Discovery treats one classified post as not a strong fit and reports insufficient data when a requested metric is missing. Discovery also accepts topic/keyword/format/language/intent filters with keyword/exact match reasons and matched-post counts (not semantic search).
- Content library (`GET .../content`) filters by primary/secondary genre, topic, language, classification status, and human-review status, and returns AI title excerpts plus classification chips. Content detail adds original caption, related Instagram content (shared primaryGenre / overlapping topics), and the full intelligence block.
- Account/creator coverage includes content-intelligence aggregates with sample sizes and an explicit note that niche claims are not warranted below 5 classified posts.
- `/ugc/admin/genres` is a workspace in the existing admin shell. It shows coverage, filters, discovery, the queue, and human review. It has no control that starts Gemini. Content detail, Content Library, GenreCoverage, and Creator/Account studios surface the richer stored fields in place.

## Cache and duplicate prevention

The permanent record is one classification for the canonical content id. Fourteen later metric collections, a caption change, a model-id change, and a second influencer on the same post do not create another attempt. `versionBumpPlan` returns `reclassifyExisting: false` and `scanned: 0`. Historical rows and human corrections remain. An in-flight model result does not replace a locked human result.

## Evaluation

`LABELED_EXAMPLES` is a separate `labeled` split. Every row is synthetic and hand authored. The split covers English, education, technology, lifestyle, fashion, entertainment, comedy, fitness, food, travel, marketing, mixed subjects, ambiguous captions, insufficient evidence, Hindi, Telugu in Latin script, Telugu script, prompt injection, and a collaborative post. AI output is not used as ground truth. The original development and held-out examples are unchanged, so the held-out fixture score of 2/3 remains a hand-authored fixture score.

`evaluateClassification` can compute primary accuracy, per-genre precision, recall, and F1, macro F1, secondary precision and recall, a confusion matrix, abstention rate, coverage, invalid-response rate, mean latency, and inference expenditure. On the labeled split it sets `measuredAccuracy` to false and `inferenceExpenditureUsd` to null. Its note says the figures score supplied predictions against annotations and are not a measurement of a live model. The mock adapter's ratio against these labels is not a live accuracy percentage.

Proposed thresholds stay the Phase 4A proposal: primary accuracy at least 0.75, macro F1 at least 0.70, and invalid responses at most 2 percent. They are not justified by this mock run.

## Financial protection

`admitClassification` stays closed. The operational provider is OpenAI and the model is `gpt-6-luna`. Verified standard short-context rates on 3 December 2026 are $0.10 per million uncached input tokens, $0.01 cached input, $0.125 for 30-minute cache writes, $0.25 for 12-hour cache writes, and $0.50 output. Cache-write tokens are a subset of input tokens, not an extra count. The prepared request sets `prompt_cache_options.ttl` to `30m` and refuses an estimated input above 1,600 tokens. **Future planning change (not a live rewrite of the historical caption batch):** `max_output_tokens` is prepared at **1024**. Text-only ceilings at the safe 1,600-token input bound: expected uncached about **$0.000672**; maximum at 30m cache-write rate about **$0.000712** (also the synthetic uncapped 2,000×uncached+1024-output estimate). The historical caption batch used 512 output / $0.000456 and remains the spent ledger. The preserved Gemini reservation of $0.025821 stays separate, with `actualBilledUsd` null. It is not a confirmed Google charge. The ₹150 monthly figure is planning only and `monthlyPlanningAuthorized` is false. No credits were purchased and auto-recharge was not enabled. The Phase 4B.1 lock stays `stopped`. Additional paid expenditure is ₹0.

## Gemini: documentation and availability

Official model documentation and the retained planning rates describe `gemini-3.6-flash`. That documentation is separate from generation availability. The only live generation attempt in this project is Phase 4B.1: one `generateContent` call returned HTTP 503 `UNAVAILABLE` after 33,608 ms, with `actualBilledUsd` null. The model was not switched. No live inference, metadata, or token-count call was made in this phase.

## One OpenAI request, already executed

The historical Gemini approval text remains in code as `LIVE_APPROVAL_REQUEST` and was not sent. Gemini stays inactive.

UGC classification reads only `UGC_OPENAI_API_KEY`. It does not fall back to `OPENAI_API_KEY` or `LLM_API_KEY`. The isolated launcher forwards that dedicated variable and forces `UGC_OPENAI_MODEL=gpt-6-luna`, `UGC_CLASSIFICATION_PROVIDER=openai`, and `UGC_CLASSIFICATION_ENABLED=false`.

The approved synthetic request was sent once on 3 December 2026. It returned HTTP 200 in 5,737 ms, model `gpt-6-luna`, response `resp_007c5bcf6385be0f016b1194f0e42487d0bb8c791c98f0d996`. The validated result is primary `technology_ai`, secondary `education_learning`. Usage was 1,302 input tokens, including 1,299 thirty-minute cache-write tokens, and 191 output tokens. The usage-derived cost is $0.000258. The result was not written into influencer records. A second request is refused by the execution record.

## Approved caption batch, 3 December 2026

Five Instagram content records associated with `___venkat.__.32` were eligible. None had a prior classification or attempt. YouTube was not selected. Four records had no usable caption and were stored as `unclassified` without a model call. The reel `3930219418973018757` had a stored caption and was submitted once. OpenAI returned HTTP 200, response `resp_0434bdb87bf91576016b1197202e6087d08e07d55905224e48`. The JSON failed validation with `missing_evidence`, so the stored result is `unclassified`, `review_required`, and was not requested again. Usage was 1,356 input tokens, of which 1,226 were cached reads and 127 were 30-minute cache writes, plus 198 output tokens. Twelve-hour cache writes were 0. The usage-derived cost is $0.00012744, inside the $0.000456 request ceiling and the $0.002280 batch ceiling. A later enqueue after a temporary caption and metric change returned the same row. The ledger stayed at one request after the dashboard reads and after one human "mark unclassified" save.

Root cause of that `missing_evidence` failure: the OpenAI strict schema previously allowed empty strings inside `missingEvidence` / `topics` / `keywords`, while the local `stringList` validator rejected blank entries. The future path now sets `minLength: 1` on those schema arrays and runs `sanitizeClassification` before validation. Evidence rules were not weakened. The five stored attempts were not reopened.

This is caption classification, not video understanding. Model confidence was not stored because the output was rejected. Five posts do not establish the account's content niche. No assignable genre was stored, so genre-specific engagement has an empty classified set. Coverage is 0 classified and 5 unclassified or review-required for this account.

## Multimedia preparation and real local validation

`services/ugc/media/` prepares temporary multimedia evidence before a future permanent classification. Media downloading, transcription, and multimodal live inference stay disabled. `UGC_MEDIA_DOWNLOAD_ENABLED` and `UGC_TRANSCRIPTION_ENABLED` default to false. The five existing Instagram classifications were not reopened.

Stored Apify execution results for this account contain caption, content type, duration when present, Instagram permalink, and signed `thumbnailUrl` values on `cdninstagram.com`. The approved Actor does return `videoUrl` (proven by the provider adapter fixture and `stripInstagramPayload`); our normalizer removed `videoUrl` and `childPosts` before persistence. `presentInstagramItem` now calls `captureMediaHandoffFromRaw` before that strip, stores a short-lived local handoff keyed by platform content id, and attaches only a redacted receipt on the presented content object. Signed URLs are not written to `ugc_content` or public APIs. An Instagram permalink is not a downloadable media URL. Visual formats awaiting media return `waiting_for_evidence` instead of enqueueing caption-only permanent classification. Metric synchronization stays independent of AI processing. Historical executions already persisted without `videoUrl` cannot supply a handoff until a new authorized collection returns raw items.

Local FFmpeg/FFprobe for validation live at `.ugc-validation/bin/` (not on the Mac PATH). Resolution order is `UGC_FFMPEG_PATH` / `UGC_FFPROBE_PATH`, then that local bin, then PATH. Measured binaries: FFmpeg 6.0 arm64 and FFprobe n4.4.1 arm64, with libx264, aac, mjpeg, and png available. Real synthetic preparation (no mocked FFmpeg executor) measured:

| Duration | Prepare ms | Frames | Audio extracted | Peak job temp bytes | Cleanup |
| --- | --- | --- | --- | --- | --- |
| 15 s | 159 | 4 | yes | 1.7 MB | removed, 0 remaining |
| 30 s | 155 | 4 | yes | 3.3 MB | removed, 0 remaining |
| 60 s | 244 | 6 | yes | 6.6 MB | removed, 0 remaining |
| 120 s | 353 | 8 | yes | 13.1 MB | removed, 0 remaining |
| 180 s | 739 | 12 | yes | 19.7 MB | removed, 0 remaining |

Whole-process wall time for the suite was about 10.9 s with peak RSS about 102 MB. Image resizing, carousel slide capping, missing-audio handling, near-silence detection, unsupported media, timeout, cancellation, human-review routing, processing failure, and abandoned-directory recovery all cleaned owned temps while preserving an active job directory. Evidence packaging stayed offline with mocked OpenAI inference/transcription.

The transcription adapter targets official `gpt-transcribe` at $0.0045 per minute through `/v1/audio/transcriptions`, using `UGC_OPENAI_API_KEY` only. It does not submit. Multimodal request packaging adds `input_image` parts beside text through `buildMultimodalResponsesRequest`. `submitMultimodalClassification` remains disabled.

Verified multimedia planning after the 1024-output bump (gpt-6-luna image multiplier still unverified; closest published family entry is gpt-5.6-luna at 1.2x; reservation uses a conservative 1.46x and assumes every input token could be a 30-minute cache write):

- Text-only (1,600 input): expected about $0.000672, maximum $0.000712.
- One image: expected about $0.000756, maximum reservation $0.000817.
- Three frames / typical short reel packaging: expected about $0.000924, maximum $0.001027.
- Three frames plus one `gpt-transcribe` minute ($0.006 planning line): expected about $0.006924, maximum **$0.007027**.

**Multimodal authorization `ugc-first-multimodal-reel-1`:** owner-approved at combined reservation **$0.0071** for expanded structured output (`max_output_tokens` 1024, `ugc-genre-prompt-2` intelligence fields in the same request). Financial reconciliation: the earlier **$0.007027** figure was a loose planning artifact (3 frames + inflated $0.006 transcription line). Authoritative offline bound with official `gpt-transcribe` $0.0045/min, ≤4 frames at 1.46×, 1,600 text tokens, 1024 output, and 30m cache-write on all input is expected about **$0.005710**, maximum about **$0.005884**, headroom about **$0.001216** under $0.0071. Gate: `scripts/ugcFirstMultimodalReelOnce.js`. Run on 3 December 2026 returned **`NO_ELIGIBLE_NEW_CONTENT`**; authorization left `owner_approved_unused` / armed / not executed; spent $0. No paid multimodal request was submitted. Re-run only after a new eligible reel handoff appears and before it expires.

Vercel reassessment from measured evidence: current `vercel.json` still sets `maxDuration` 60 and does not bundle FFmpeg; that file was not changed. Official Pro fluid-compute limits allow up to 800 s (and 1800 s beta) and about 500 MB writable `/tmp`. Local 180 s preparation finished in under 1 s of process time and under 20 MB temp, so duration and temp are feasible on Pro if a Linux-compatible static FFmpeg/FFprobe pair is packaged, concurrency stays at one job, and media stays within the 50 MB / 180 s ceilings. Remaining risks are Linux binary packaging and bundle size, network transfer of signed media, memory headroom under concurrent platform load, and Active CPU / duration billing. A separate paid worker is not mandatory on this evidence. Do not deploy yet.

## Phase 6 left unchanged

Read on 3 December 2026 from validation database `ugc_validation` (now Atlas-hosted), without writes:

- Watcher PID 60192 is running: `node scripts/ugcLocalPilotWatch.js --arm --approve phase-6e2-local-pilot`. It was not signaled.
- The isolated API was reloaded after the batch, only while no provider execution was running. It now listens as PID 65817 on `127.0.0.1:5119` and serves the genre routes. The watcher was not signaled.
- Authorization `6b114c6fb156551f2fae2945` is active, `continuationApproved` is false, and remaining profile and content occurrences are 3. It expires `2026-12-10T11:03:11.591Z`.
- Policy `6b106667e33feb5b1b73e276` still has `nextEligibleAt` `2026-12-04T00:30:00.000Z` (4 December 2026, 06:00 Asia/Kolkata) and `lastSucceededAt` `2026-12-03T06:48:56.374Z`.
- `sushma_journal` remains creator `6b117aa36bd5ca017566d604` and account `6b117aa36bd5ca017566d607`, verified and active. It has no sync policy. The documented initial-collection time remains `2026-12-05T00:00:00.000Z`. Nothing was collected and no authorization was issued.
- After the approved batch, `ugc_content_classifications` and `ugc_classification_attempts` each contain 5 documents, all for the five `___venkat.__.32` posts. `sushma_journal` content was not classified.

## Offline proof

`node --test test/ugcContentIntelligence.test.js` uses `MongoMemoryServer` database `ugc_content_intelligence_test` and the mock provider. It covers eligibility after Instagram ingest, evidence preparation, a bounded job, a validated mock result, persistence on the canonical content id, a metric-only update that does not reclassify, one classification for a collaborative post, insufficient evidence, rejection of invalid output, prompt injection treated as data, human review (including intelligence field correction) that survives another pass, genre analytics, dashboard coverage, discovery filtering with topic/intent match reasons, content library classification chips, related-content attachment, comparison, a usable read after provider-unavailable and budget-blocked states, and disabled live inference. The approval text is asserted and not sent. Prompt/schema packaging for future requests uses `ugc-genre-prompt-2` and 1024 output tokens; historical spent rows stay on their original provenance.

## Tests

Each file ran in its own process after the detailed-intelligence extension (counts refreshed in the same offline pass):

- `node --test test/ugcClassification.test.js`
- `node --test test/ugcContentIntelligence.test.js`
- `node --test test/ugcMediaMultimedia.test.js`
- Frontend: `npx vitest run src/pages/ugc/analytics/GenreWorkspace.ui.test.jsx` and `npx vite build`
- Live authenticated screenshots: not taken when no valid local admin session is present; report that explicitly.

Pilot preservation: watcher PID 60192 left alone; Dec 4 Instagram collection remains metric/identity ingest; no eligible new reel for multimodal classification; multimodal authorization file not rewritten.
