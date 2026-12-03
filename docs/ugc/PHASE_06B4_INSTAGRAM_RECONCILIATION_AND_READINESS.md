# Phase 6B.4 — Instagram financial reconciliation and live synchronization readiness

Updated: 2 December 2026.

Local verdict: **BLOCKED BEFORE LIVE EXECUTION**.

The unresolved $0.50 exposure is retained. No charge revision was written. The closed retry authorization was not reopened. The prepared command refuses `--execute` before a database connection, a credential read, or an Actor request. Additional expenditure is ₹0. This is not approval to submit a run.

## 1. Reconciliation findings

The two Phase 1F executions are still failed submissions with no Actor run id and a null actual charge.

| Execution | Operation | Status | Run id | Reserved | Actual | Charge | Budget |
| --- | --- | --- | --- | ---: | --- | --- | --- |
| `6b0d9c7f6485dc04190f76d1` | `instagram_profile` | `failed` | none | $0.10 | null | `unknown` | `unsettled` |
| `6b0d9c7f6485dc04190f76d5` | `instagram_content` | `failed` | none | $0.40 | null | `unknown` | `unsettled` |

Budget day `2026-11-30` for `instagram-data-api/instagram-scraper` still has reserved $0.50, settled $0.003233, `limitUsd` $1.00, and `spendingRestricted: false`. The unsettled ids are exactly those two executions. The succeeded retries `6b0da0b18a5ed4c33ebcc885` and `6b0da0c08a5ed4c33ebcc8c6` remain settled at $0.001193 and $0.002040. `ugc_charge_revisions` contains 0 documents.

The retry authorization `phase-1f2-instagram-retry` is `closed`, reason `completed`, `ownerAcceptance` `unresolved_exposure_retained`, `priorExposureUsd` 0.5, and both remaining uses are 0.

`applyChargeRevision` cannot settle either failed row. It requires a finite previous amount, a known settled charge, and it refuses a decrease. A null previous amount returns `charge_mismatch` before any revision document is inserted. Passing a fabricated previous amount of 0 still returns `charge_mismatch` and leaves `actualUsd` null, but it inserts a pending revision first. That call was made only on a disposable database. It must not be used as a probe against `ugc_validation`.

A new authorization key is not supported. `consumeRetryAuthorization` accepts only `phase-1f2-instagram-retry`. That record is closed, and issuing it again returns the closed record with `already: true`. It does not become `active`. The synchronization runner also returns `unknown_charge` while either row stays unresolved.

The owner statement of a Free plan and $5 of available credit was recorded. This phase did not call Apify, so it did not verify the current plan, the usage ceiling, or which billing cycle that $5 belongs to.

## 2. Evidence supporting each finding

Read-only query of `mongodb://127.0.0.1:27018/ugc_validation` on 2 December 2026, with `autoIndex: false` and no writes. The same fields were still unchanged after the disposable tests.

Stored failure evidence:

- Profile started `2026-11-30T15:55:43.182Z` and completed `2026-11-30T15:55:44.442Z` (1,260 ms).
- Content started `2026-11-30T15:55:44.444Z` and completed `2026-11-30T15:55:44.714Z` (270 ms).
- Both errors are `temporary_provider_failure` with the message `The provider did not accept the run.`
- Both `providerRunId` values are null. The adapter used that message for every non-authentication HTTP rejection and did not store the HTTP status.

Phase 1F.1 reproduced the missing `Content-Type` on the input-validation endpoint: HTTP 400, `invalid-header`. That call does not create a run. The same bodies with the header returned `valid: true`. The original `POST /runs` bodies were not stored, so the exact response of those two submissions is not in the ledger.

Phase 1F.2 read Apify run history before its retry and found only the two Phase 0C runs. Its own runs are `2eRN38DX7LolE8rtJ` and `zPNG3QwngOktI7AQP`. Account usage moved from $0.021107 to $0.024354. The two settled run totals are $0.003233. The remaining $0.000015 was described as request metering, and it is not stored against either failed execution id.

The current $5 figure does not identify those executions. Phase 1F.2 recorded $5.00 included credit and $4.975646 remaining after the retry. A console value of $5 can be the included allowance, a rounded remainder, or a later cycle. Those cases were not distinguished.

The verified account is still `6b0d9c7f6485dc04190f76c8`, platform `instagram`, id `44314487500`, handle `___venkat.__.32`, status `active`, identity `verified`.

## 3. Remaining financial blockers

- The $0.50 reservation is still unresolved exposure, not settled spend.
- Zero-charge reconciliation is not established and was not applied.
- `applyChargeRevision` is the wrong tool for a null charge, and a fabricated zero writes a pending revision before it fails.
- The only retry authorization is closed. A second key is rejected.
- `runSynchronization` refuses `unknown_charge` for this account.
- The engine returns `duplicate_operation` for another profile or content execution unless that closed authorization is consumed, which it cannot be.
- The Apify plan, usage ceiling, and billing cycle were not re-read in this phase.

## 4. Free-plan execution safety

The owner confirmed a Free subscription, $5 available credit, and ₹0 of paid expenditure. No upgrade or overage is authorized.

An internal cap is not a provider control. The adapter sends `maxTotalChargeUsd` on `POST /runs` (`0.10` for a profile, `0.40` for content) together with `maxItems` and `memory=256`. The engine also rejects an Instagram cap outside `(0, 1]`. The fallback Actor throws `fallback_disabled`. `includeViews` is false on the current content input.

Phase 1F.2 observed `plan.id === FREE`, `isPaying === false`, monthly base price $0, and a usage ceiling equal to the $5 included credits, which meant paid overage was not available then. This phase did not repeat that read. A future submission is unsafe until those provider-side checks are true again immediately before the call: Free plan, not paying, usage ceiling equal to included credits, remaining included credit covering the unresolved $0.50 plus the new $0.50 cap, and no active run of the primary Actor.

`UGC_LIVE_SYNC_ENABLED` was not enabled. `assertOffline` still throws `provider_execution_disabled` when a synchronization is marked live. `assertLiveProviderAllowed` still requires both `UGC_ENABLED` and `UGC_PROVIDER_EXECUTION_ENABLED`.

## 5. Proposed synchronization scope

Prepared, not started:

- Account `___venkat.__.32`, verified id `44314487500`, account document `6b0d9c7f6485dc04190f76c8`.
- Provider and Actor `instagram-data-api/instagram-scraper`.
- One profile collection and one content collection.
- At most five latest content items.
- No fallback provider, no automatic resubmission, and no media download.
- Content follows only after a succeeded profile whose returned id is `44314487500`.
- Ingestion, canonical content, historical snapshots, and analytics readers stay the existing services. They are not invoked by the prepared command.

The eventual successful run would be allowed to write ingestion and dashboard snapshots only after a separate owner approval and a financial gate that does not exist yet. The current command does not write.

## 6. Expected and maximum credit consumption

Historical observation, not a guarantee of the next charge:

| Collection | Historical usage | Approved cap |
| --- | ---: | ---: |
| Profile | $0.001193 | $0.10 |
| Five content items | $0.002040 | $0.40 |
| Combined | $0.003233 | $0.50 |

The published event estimate in the adapter is start $0.0005, profile $0.000693, and post $0.000308. That estimates the same $0.001193 and $0.002040. It is not a bill.

This phase consumed no credits. Maximum additional expenditure authorized for the phase is ₹0, and that limit was met.

## 7. Offline test results

Disposable database and mocks only. `ugc_validation` was not a test target.

| Suite | Result |
| --- | --- |
| `test/ugcInstagramReconciliation.test.js` | 6 passed. The proposal retains the exposure, a null revision does not insert a document, a fabricated zero does not change the execution or the $0.50 reservation, the closed authorization stays closed, a new key is refused, and the command exits 2. |
| `test/ugcSynchronization.test.js` | 13 passed. Includes mocked ingestion, historical snapshots, no second submission after interruption, and `unknown_charge`. |
| `test/ugcDurableExecution.test.js` | 23 passed. Includes one submission, the single-use Phase 1F.2 authorization, and the preserved unknown charge. |

No test called Apify, YouTube, or Gemini.

## 8. Exact manual owner actions

1. Keep the $0.50 reserved. Do not set either failed `actualUsd` to 0, and do not call `applyChargeRevision` against `ugc_validation`.
2. If a later settlement is required, obtain provider evidence that names these two executions or shows that no run was created for them. A $5 balance is not that evidence. The original HTTP responses are not stored, so a new Apify usage export for 30 November 2026 around `15:55:43Z` is required before any zero can be considered.
3. Do not reopen `phase-1f2-instagram-retry`. A replacement authorization needs a new design that the current `consumeRetryAuthorization` will not accept. That design was not added.
4. Immediately before any future submission, re-check the Apify plan from the provider: Free, not paying, usage ceiling equal to included credits, remaining credit at least $1.00, and no active primary-Actor run. Confirm `maxTotalChargeUsd` is still sent.
5. Give a separate explicit approval after those checks. Approval of this document is not that approval.

## 9. Exact proposed live execution command

Plan only, no provider request:

```bash
node scripts/ugcInstagramOperationalSync.js
```

The execute form is present and fail-closed. It exits 2 with `financial_blocker_retained` and does not submit a run:

```bash
node scripts/ugcInstagramOperationalSync.js --execute --approve phase-6b4-instagram-one-profile-latest-5
```

Do not run `scripts/ugcInstagramRetry.js`. That script belongs to the completed Phase 1F.2 retry and can contact Apify.

No Actor run was submitted.
