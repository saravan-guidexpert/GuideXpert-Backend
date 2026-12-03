# Phase 8 — AI comparison intelligence

Updated: 3 December 2026.

Verdict: **OFFLINE PASS**. On-demand AI influencer comparison is implemented behind `UGC_AI_COMPARISON_ENABLED=false`. Deterministic Phase 5A/5C comparison remains the source of numeric truth. Live OpenAI comparison was not executed. Additional paid expenditure is ₹0. Operational Mongo remains Atlas `ugc_validation` through existing `MONGODB_URI` only.

## 1. Existing comparison components reused

- Deterministic engine: `services/ugc/comparison/compare.js` (`compareSubjects`, contract `ugc-comparison-1`).
- Query parser: `services/ugc/comparison/request.js`.
- Admin route gate and `GET /api/admin/ugc/analytics/comparisons`.
- Discovery: `intelligence.discoverInfluencers` + frontend `getUgcGenreDiscovery`.
- OpenAI credential isolation pattern from classification (`UGC_OPENAI_API_KEY` only).
- Fingerprint helper: `services/ugc/ingestion/fingerprint.js`.
- Operator grant pattern: `request_ai_comparison` added to EXPLICIT grants.
- Frontend workspace: `/ugc/admin/comparisons` (`ComparisonPage.jsx`) enhanced in place.

## 2. Updated comparison architecture

New module: `services/ugc/comparison/ai/` (`evidence`, `prompt`, `schema`, `validate`, `provider`, `fingerprint`, `budget`, `lifecycle`, `request`).

Persistence:

- `ugc_ai_comparison_attempts` (`UgcAiComparisonAttempt`) — lease, `submissionStarted`, ambiguous terminal states.
- `ugc_ai_comparisons` (`UgcAiComparison`) — durable reports and history.

Financial ledger provider key: `openai-comparison` (separate from Instagram `UgcBudgetDay`, classification caption batch, and transcription).

## 3. User-triggered execution enforcement

AI inference is admitted only through:

- `POST /api/admin/ugc/analytics/comparisons/ai`
- `POST /api/admin/ugc/analytics/comparisons/history/:id/refresh`

Both require UGC section access, `request_ai_comparison` grant, `admitAiComparison()` (closed by default), and `UGC_AI_COMPARISON_ENABLED === 'true'` before any live fetch. Client provider/model/budget fields are rejected.

Zero AI on: page open, selection, filters, discovery, deterministic GET, history GET, sync, onboarding, classification, metric updates, component mount.

## 4. Deterministic comparison functionality

Unchanged numerical tables/charts/rankings rules. `rankings.overall` remains unsupported. GET `aiInsights` stays non-generative.

## 5. Discovery filters

Extended allow-list and matching: `platform`, `detailedGenre`, `avgViewsMin` / `avgViewsMax`, `postsPerDayMin`, plus existing genre/topic/keyword/language/intent/format/followers/engagement/coverage. Results include `matchedContent` references. Still `liveInference: 'disabled'`.

## 6. Campaign objective support

Objectives: `overall_performance`, `content_genre_relevance`, `engagement_growth`, `brand_awareness`, `product_promotion`, `educational_campaigns`, `engineering_admissions`, `collaboration_suitability`, `custom`. Optional structured requirements are normalized server-side. No invented collaboration prices. No audience geography inferred from content language.

## 7. AI prompt and structured output schema

- Prompt version: `ugc-comparison-prompt-1`
- Schema version: `ugc-comparison-1`
- Responses API strict JSON, `store: false`, no retries, no fallback, one-shot report.

## 8. Evidence assembly

Bounded package from `compareSubjects` + stored classifications/top posts. Stable evidence ids (`metric:`, `post:`, `genre:`). Media URLs scrubbed. No download, transcription, or reclassification during comparison.

## 9. MongoDB comparison persistence

Reports store subjects, objective, requirements, period, snapshot summary, fingerprint, structured result, provider/model/versions, timestamps, usage, settlement, outdated flag, parent lineage. No raw media or full provider payloads.

## 10. Duplicate and concurrent request prevention

Fingerprint over sorted subjects, scope, objective, normalized requirements, metrics/evidence digests, prompt/schema versions. Matching completed reports return with zero provider calls. Atomic attempt claim + `submissionStarted` before network. Ambiguous/timeout states do not retry. Refresh uses a distinct idempotency suffix keyed by parent report id.

## 11. Comparison history and refresh

`GET /comparisons/history`, `GET /comparisons/history/:id` (recheck can mark `potentiallyOutdated` without regenerating), `POST .../refresh` creates a new report under the same gates.

## 12. Financial controls

`admitAiComparison()` always closed offline. Envelope: max 5 influencers, 12,000 input tokens, 2,048 output tokens. Conservative maximum estimated exposure (all input as 30m cache-write + 2048 output at verified gpt-6-luna rates): **$0.002524**. Expected uncached about **$0.002224**. Not a provider spending guarantee. Ledger provider: `openai-comparison`.

## 13. Backend and frontend regression results

| Suite | Result |
| --- | --- |
| `node --test test/ugcAiComparison.test.js` | 12 passed |
| `node --test test/ugcComparison.test.js` | 8 passed |
| `node --test test/ugcComparisonApi.test.js` | 2 passed |
| `node --test test/ugcProductionSafety.test.js` | 11 passed |
| `node --test test/ugcContentIntelligence.test.js` | 9 passed |
| Vitest ComparisonPage + UgcWorkspace | 7 passed |
| `npx vite build` | succeeded |

## 14. Frontend screenshots

Authenticated operational acceptance (3 December 2026) used local admin `ugc-local-operator` against `http://localhost:5173/ugc/admin/comparisons` proxied to isolated API `:5119` / Atlas `ugc_validation`. Captures are under `docs/ugc/screenshots/phase-08/` (`01`–`11`). Accessibility verification confirmed sections A–L, discovery add-to-compare, deterministic charts/growth/genres, Generate AI Comparison, empty history, and missing-data warnings.

## 15. Estimated cost per comparison

| Case | Estimate |
| --- | --- |
| Expected uncached (12k in / 2048 out) | ≈ $0.002224 |
| Conservative max (12k as 30m cache-write + 2048 out) | ≈ $0.002524 |

## 16. Exact first live comparison approval proposal (UNSENT — STOPPED)

Do not execute. Do not activate. Sufficient analytics-eligible Instagram pair is not available.

```
Approve one live OpenAI AI influencer comparison request. Do not execute this text.
Credential: UGC_OPENAI_API_KEY only. Model: gpt-6-luna. API: Responses. store: false.
Request count: 1. Retries: 0. Fallback: disabled.
Proposed subjects (NOT analytics-complete as a pair):
  account:6b0d9c7f6485dc04190f76c8 (___venkat.__.32) — verified; 5 associated contents; 3 metric snapshots; growth observed; genres unclassified/insufficient_evidence.
  account:6b117aa36bd5ca017566d607 (sushma_journal) — verified; 0 content associations in compare sample; 1 metric snapshot; no growth pair; no publishing sample.
Objective: engineering_admissions.
Evidence: bounded deterministic package from compareSubjects + stored classifications only.
  No media download. No transcription. No reclassification. No YouTube derived intelligence.
Maximum input tokens: 12000. Maximum output tokens: 2048.
Maximum estimated exposure: $0.002524 (planning; not a provider guarantee).
Ledger: openai-comparison only. Do not charge Instagram, classification, or transcription budgets.
UGC_AI_COMPARISON_ENABLED remains false. request_ai_comparison grant remains absent.
Initiation path when later approved: authenticated frontend Generate AI Comparison only.
Hard stop reason: second Instagram account lacks associated collected content for side-by-side evidence.
```

## 17. Confirmation of zero live AI requests

Operational acceptance reconfirmed zero OpenAI / Apify / Gemini / YouTube provider executions. `ugc_provider_executions` openai/openai-comparison counts remained 0. History/compare/discovery reads returned 200 with no provider delta. POST `/comparisons/ai` returned 403 `operational_permission_required` with zero provider calls. `UGC_AI_COMPARISON_ENABLED=false` forced by `.ugc-validation/start-operational-api.js`. Offline `test/ugcAiComparison.test.js`: 12/12 pass (cache reuse, concurrent claim, explicit refresh, outdated-on-read).

## 18. Existing Phase 6 and Phase 7 preservation

Watcher PID `13295` (`ugcLocalPilotWatch.js --arm --approve phase-6e2-local-pilot`) uninterrupted. Isolated API reloaded only when Phase 8 routes were missing; current listener PID `18390` on `127.0.0.1:5119`. Phase 7 multimedia authorization untouched. Classification rows not reopened. No production flag changes, no commits/pushes/deploys, no media download, no paid inference.

## 19. Remaining genuine blockers

- Only one Instagram account (`___venkat.__.32`) has associated collected content usable in deterministic compare; `sushma_journal` is verified with a metric snapshot but zero associations / empty publishing sample.
- Identified genres remain `unclassified` / `insufficient_evidence` (metadata_only); no meaningful genre/topic coverage for `engineering_admissions`.
- Live comparison still requires owner approval, temporary flag enablement, `request_ai_comparison` grant, and financial admission opening — none activated.
- YouTube derived intelligence remains compliance-gated and was excluded.
