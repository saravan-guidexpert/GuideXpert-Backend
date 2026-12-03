# Phase 5A — Deterministic Influencer Comparison Engine

Verdict: **PASS offline.** The comparison engine reads stored analytics and does not call Gemini. Phase 4B remains blocked on the HTTP 503 from `gemini-3.6-flash`. No new phase was started.

Date: 2 December 2026. Additional expenditure is ₹0.

## 1. Architecture

`compareSubjects` accepts two to five creator or account subjects. It rejects duplicates, archived records, unknown ids, and creators outside an optional allow-list. Each subject is loaded through the existing `readAccountAnalytics` or `readCreatorAnalytics` reader, so likes, comments, views, engagement, growth, and posting use the Phase 3 formulas instead of a second implementation.

The engine then assigns a comparability status to each metric pair, calculates absolute and relative differences, and writes factual statements. Those statements are labelled `deterministic`. `aiInsights.available` is false. There is no overall winner and no weighted score.

A creator with Instagram and YouTube accounts stays `mixed`. Followers and subscribers are kept on their own accounts. `combinedAudience` is null.

No HTTP route was added. `/ugc/admin/comparisons` is unchanged.

## 2. Files

Created:

- `services/ugc/comparison/contract.js`
- `services/ugc/comparison/compare.js`
- `services/ugc/comparison/index.js`
- `test/ugcComparison.test.js`
- `docs/ugc/PHASE_05A_INFLUENCER_COMPARISON_ENGINE.md`

No frontend, `.env`, feature-flag, financial, or Gemini lock file was modified.

## 3. Response contract

Version: `ugc-comparison-1`.

The response contains the subjects, platform identities, applied filters, comparison time, per-account audience, content, engagement, and posting metrics, genre availability, pairwise differences, comparability statuses, warnings, shared content ids, deterministic insights, and AI availability. Rankings exist only for a metric when every pair is `comparable`. The overall ranking is `unsupported`.

Provider credentials, raw provider payloads, financial records, and execution details are not included.

## 4. Metric definitions

Audience values are the latest provider-reported observation. Collected likes, comments, and views come from `summarize` on the latest observation per content item. Missing values stay missing. A stored zero remains zero.

Engagement reuses `engagement` and `viewEngagement`:

- Follower-based: `(likes + comments) / followers × 100`, Instagram only.
- Subscriber-based: `(likes + comments) / subscribers × 100`, YouTube only.
- View-based mean: each item's rate, averaged.
- View-based aggregate: summed interactions divided by summed views.

Growth reuses `growth`. One observation returns `insufficient_data`. A zero baseline returns no percentage. Relative differences use the same rule and cannot become infinite.

Provider-reported lifetime counts and collected-sample counts are separate fields.

## 5. Same-platform comparison

Two accounts on one platform can rank a metric when both values are present, the samples are complete, the observation windows are compatible, and the content does not overlap. Equal values share a rank. A zero baseline still has an absolute difference and a null relative difference.

## 6. Cross-platform comparison

The same formula on Instagram and YouTube is `limited_comparability`, with the platform difference disclosed. It is not ranked. Follower-based engagement paired with a platform that has no followers is `unsupported`. Follower-based and view-based rates are never placed on one ranking.

## 7. Comparability rules

Statuses are `comparable`, `limited_comparability`, `incompatible_metric`, `insufficient_data`, `unsupported`, and `missing`.

The status considers the formula, the platform, the denominator, observation overlap, publication filters, ownership scope, sample truncation, collection coverage, and shared content. Partial samples and shared content lower a content or engagement metric to `limited_comparability`. Growth windows that do not overlap are `incompatible_metric`. There is no confidence percentage.

## 8. Ownership and overlap

Ownership filters are `owned`, `associated`, and `collaborator`, passed through to the existing readers. One association query, one content query, and one snapshot query identify content ids shared by the subjects, up to the sample cap. Shared items are listed and are not added together. A creator's several accounts are not summed into one audience or one like total.

## 9. Deterministic insights

Each insight names its metric ids and its source, `deterministic`. The validation comparison produced these statements:

- Validation creator (youtube) has a higher average observed like count than Validation creator (instagram) within the selected sample.
- Validation creator (youtube) has more available view observations in the selected sample.
- Follower-based engagement and view-based engagement use different denominators and cannot be directly ranked.
- Observed publication times describe the collected sample. They are not a complete posting schedule and do not identify an optimal posting time.

Both stored creators use the display name "Validation creator", so the statement adds the platform. No campaign recommendation or overall score is produced. Requested demographics, authenticity, conversion, ROI, price, predicted reach, and guaranteed engagement are ignored and reported as unsupported.

## 10. Genre readiness

`readGenreAnalytics` runs for stored active classifications, or for fixtures supplied by a test. The validation database has no classifications, so genre availability is `unavailable`. No genre was assigned to the real creators. A disposable fixture with five Technology and AI items produces a dominant genre. A requested genre filter without classifications is `unsupported`.

## 11. Validation output

Read-only comparison of the two active creators in `mongodb://127.0.0.1:27018/ugc_validation` on 2 December 2026. These figures came back from the readers. They are not constants in the comparison module.

| Metric | Instagram | YouTube |
| --- | --- | --- |
| Followers | 645 | unsupported |
| Following | 397 | unsupported |
| Subscribers | unsupported | 37,100,000 |
| Provider content count | 10 | 34,005 |
| Lifetime views | unsupported | 41,486,344,812 |
| Collected / owned / collaborator | 5 / 4 / 1 | 5 / 5 / 0 |
| Likes total / average | 854 / 170.8 | 980 / 196 |
| Comments total / average | 24 / 4.8 | 5 / 1 |
| Views total / average / contributing | 14,879 / 14,879 / 1 | 50,830 / 10,166 / 5 |
| Mean follower engagement | 27.2248% | unsupported |
| Mean view engagement | 2.9706% from one item | 2.2307% |
| Aggregate view engagement | 2.9706% from one item | 1.9378% |
| Audience growth | insufficient_data | insufficient_data |

Follower-based engagement versus YouTube is `unsupported`. Cross-platform view engagement and average likes are `limited_comparability`. Neither is ranked. The overall ranking is `unsupported`. Shared content count is 0. Genre availability is `unavailable`.

## 12. Query performance

At most five subjects are accepted. Each subject uses one existing analytics read, which already batches content and snapshots. Overlap detection adds three bounded queries for all subjects together. Pagination stays inside the reader and is separate from the aggregate sums. The validation read completed in under a second and made no provider call.

## 13. Test results

`node --test test/ugcComparison.test.js`: 8 passed, 0 failed. Coverage includes same-platform ties, a finite zero baseline, missing views, duplicate and archived subjects, authorization, cross-platform denominators, shared content, ownership, non-overlapping growth, publication range, historical cutoff, sample truncation, the 500-item cap, genre fixtures, mixed-platform accounts, and the absence of a provider execution write.

`node --test test/ugcAnalytics.test.js`: 7 passed, 0 failed.

## 14. Preservation

The Gemini lock `.ugc-validation/gemini-text-health-4b1.json` is still `stopped`, and its modification time did not change. The planning ledger remains reserved $0.025821, remaining $0.974179, and `actualBilledUsd` null. The Instagram budget day is still reserved $0.50 and settled $0.003233. The comparison read did not change those budget documents. `UGC_CLASSIFICATION_ENABLED` remains false.

## 15. Limitations

The comparisons page is not wired to this contract. Posting frequency is not ranked while the collected sample is incomplete. Cross-platform rates are disclosed and not ranked. Genre comparison waits for real classifications. Overlap detection stops at the sample cap. Identical display names are distinguished by platform in the insight text.

## 16. Next phase

A later phase can render this contract at `/ugc/admin/comparisons`. That needs its own approval. Do not retry the Gemini health check and do not start Phase 4B.2 from the HTTP 503.
