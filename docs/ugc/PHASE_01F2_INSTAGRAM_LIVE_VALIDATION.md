# Phase 1F.2 — Controlled Instagram Live Validation Retry

## 1. Phase verdict

**CONDITIONAL PASS.**

One Instagram profile run and one Instagram content run completed through the existing execution engine, the primary Actor, and the corrected validation transport. Both runs succeeded, both charges are known, and both stayed inside the approved caps. The account id matches the previously observed id `44314487500`.

The earlier Phase 1F profile and content executions remain failed, with `actualUsd: null`. Their combined $0.50 reservation is still unresolved exposure. It is recorded separately from the new actual spend. No YouTube call, Gemini call, credit purchase, subscription change, or production change was made.

## 2. Previous execution reconciliation

Apify run history for `instagram-data-api/instagram-scraper` contained only the two Phase 0C runs before this retry. No run id exists for either Phase 1F submission.

| Execution | Operation | Status | Run id | Reserved | Actual | Charge |
| --- | --- | --- | ---: | ---: | --- | --- |
| `6b0d9c7f6485dc04190f76d1` | `instagram_profile` | `failed` | none | $0.10 | null | `unknown` |
| `6b0d9c7f6485dc04190f76d5` | `instagram_content` | `failed` | none | $0.40 | null | `unknown` |

Those rows were not deleted, settled, or given a fabricated zero. The $0.50 remains reserved on budget day `2026-11-30`, and both ids remain in `unsettledExecutionIds`.

The owner’s approval of this retry is the acceptance of that unresolved exposure. It is stored on the retry authorization as `ownerAcceptance: unresolved_exposure_retained`, with `priorExposureUsd: 0.5`. That acceptance is not an actual expenditure.

## 3. Free-credit verification

Read from Apify immediately before the first Actor submission:

| Check | Result |
| --- | --- |
| Plan | `FREE` |
| `isPaying` | `false` |
| Monthly base price | $0 |
| Included credits | $5.00 |
| Usage ceiling | $5.00 |
| Ceiling above included credits | No |
| Paid overage possible | No |
| Monthly usage before the retry | $0.021107 |
| Remaining included credit | $4.978893 |
| Active runs for the primary Actor | 0 |

Remaining included credit was above the $1.00 needed to cover the unresolved $0.50 and the new $0.50 cap. The same checks were still true after the runs. Final monthly usage was $0.024354, leaving $4.975646 of included credit.

## 4. Retry authorization and safety restrictions

The general unknown-charge guard stayed in place. A new profile or content execution for this account is still refused while the original rows are failed, unknown, and unsettled.

The exception is one authorization, key `phase-1f2-instagram-retry`, in `ugc_retry_authorizations`. It is unique on `authorizationKey` through the additional index `ugc_retry_authorization_key`. It can supersede only `6b0d9c7f6485dc04190f76d1` and `6b0d9c7f6485dc04190f76d5`, and only for idempotency keys `phase-1f2-instagram-profile` and `phase-1f2-instagram-content`. Each operation started with one use. Content could be consumed only after the new profile execution had succeeded. A second account could not issue it.

Both uses were consumed by `6b0da0b18a5ed4c33ebcc885` and `6b0da0c08a5ed4c33ebcc8c6`. The authorization is now `closed` with reason `completed` and both remaining uses at 0. Closing it prevents a later restore from opening another use.

The Instagram budget-day ceiling was raised from $0.50 to $1.00 by `recordCombinedExposure` only because settled spend was still $0, spending was not restricted, and the unsettled ids were exactly the two original executions. The raise did not change `reservedUsd`, `settledUsd`, or those unsettled ids. The engine policy for this process was $1.00 so the new $0.50 could be reserved on top of the existing $0.50. The default plan cap of $0.50 was not changed.

No fallback Actor was configured. There was no automatic resubmission. The content run was not created until the profile run had succeeded, the charge was known and within $0.10, and the account id matched `44314487500`.

## 5. Actual provider requests

The isolated process connected only to `mongodb://127.0.0.1:27018/ugc_validation`. It loaded the Apify token from `.env` and did not print it. It did not load the application database URI or the YouTube key. The YouTube key passed to the transport was the non-sent placeholder `not-sent`, and no YouTube path was called.

Actor submissions:

| Order | Method | Path | Content-Type |
| --- | --- | --- | --- |
| 1 | `POST` | `/v2/acts/instagram-data-api~instagram-scraper/runs` | `application/json` |
| 2 | `POST` | `/v2/acts/instagram-data-api~instagram-scraper/runs` | `application/json` |

The other calls were `GET` polls of those two run ids and `GET` reads of their datasets. No third run was submitted.

Profile input used `resultsType: details`, `resultsLimit: 1`, `maxItems: 1`, memory 256, `maxTotalChargeUsd: 0.10`, and contacts, nested comments, and raw output off. Content input used `resultsType: posts`, `resultsLimit: 5`, `maxItems: 5`, memory 256, `maxTotalChargeUsd: 0.40`, those same three flags off, and `includeViews: false`.

## 6. Instagram profile results

Execution `6b0da0b18a5ed4c33ebcc885` succeeded. Run id `2eRN38DX7LolE8rtJ`.

| Field | Value | Availability |
| --- | --- | --- |
| Platform account id | `44314487500` | present |
| Username | `___venkat.__.32` | present |
| Display name | `ᴠᴇɴᴋᴀᴛ :⁠^⁠)` | present |
| Biography | `astrophile....` | present |
| Followers | 645 | present |
| Following | 397 | present |
| Posts | 10 | present |
| Account type | `creator` | present |
| Private | false | present |
| Verified badge | false | present |

The first stored profile result marked total content as missing because the normalizer read only `postsCount`. The same dataset item contains numeric `posts: 10`. The normalizer now accepts `posts` as that count, and the stored result was corrected from that dataset. The count was not invented.

## 7. Instagram content results

Execution `6b0da0c08a5ed4c33ebcc8c6` succeeded after the profile run. Run id `zPNG3QwngOktI7AQP`. Five items were returned. Their content ids are unique. No video file was downloaded.

| Content id | Type | Published | Likes | Comments | Views | Plays | Caption | Collaborator |
| --- | --- | --- | ---: | ---: | --- | --- | --- | --- |
| `3941108712640382891` | carousel | 2026-07-14T13:46:31.000Z | 89 | 2 | missing | missing | missing | false |
| `3938121287152486105` | carousel | 2026-07-10T10:51:02.000Z | 96 | 3 | missing | missing | missing | false |
| `3930219418973018757` | reel | 2026-06-29T13:18:34.000Z | 432 | 10 | 14879 | missing | present | true |
| `3884461590116686563` | carousel | 2026-04-27T09:58:48.000Z | 117 | 2 | missing | missing | missing | false |
| `3852770523017738323` | carousel | 2026-03-14T16:34:18.000Z | 120 | 7 | missing | missing | `…` | false |

The reel caption begins `Besties beyond the office`. The provider returned its view count even though `includeViews` was false. That value is stored as a view count. It was not copied from likes or plays. Plays were absent on every item. A missing caption stays missing; the single-character caption is a real returned value.

`collaboratorOwned: true` on the reel means that item’s owner account id was present and differed from the tracked profile id `44314487500`. The other four items are owned by the tracked account.

## 8. Field-by-field metric availability

| Metric | Profile | Content |
| --- | --- | --- |
| Stable id | present, string | present on all 5 |
| Username / type | username present | carousel or reel present |
| Display name | present | not a content field |
| Caption | biography present | present on 2, missing on 3 |
| Published time | not a profile field | present on all 5 |
| Followers | 645 | not a content field |
| Following | 397 | not a content field |
| Content count | 10, from `posts` | 5 items returned |
| Likes | not a profile field | present on all 5 |
| Comments | not a profile field | present on all 5 |
| Views | unsupported on a profile | present on 1 reel, missing on 4 carousels |
| Plays | unsupported | missing on all 5 |
| Zero versus missing | no numeric field was an actual zero | no returned count was zero; absent counts stayed missing |

## 9. Identity reconciliation

The profile run returned `44314487500`. That is the same Instagram id observed in Phase 0C, so the pending account was reconciled to `verified` with that id. No earlier verified id was overwritten. Following is 397 in this run; the Phase 0C observation was 398. Followers remain 645 and the post count remains 10. Those are new observations of a public profile, not an identity conflict.

## 10. Provider run IDs and execution statuses

| Execution | Idempotency key | Status | Run id | Dataset |
| --- | --- | --- | --- | --- |
| `6b0d9c7f6485dc04190f76d1` | `validation-instagram-profile` | `failed` | none | none |
| `6b0d9c7f6485dc04190f76d5` | `validation-instagram-content` | `failed` | none | none |
| `6b0da0b18a5ed4c33ebcc885` | `phase-1f2-instagram-profile` | `succeeded` | `2eRN38DX7LolE8rtJ` | `eugp6VnPOqcVB6sZN` |
| `6b0da0c08a5ed4c33ebcc8c6` | `phase-1f2-instagram-content` | `succeeded` | `zPNG3QwngOktI7AQP` | `05HwjgMeqTnm4tH8K` |

Final Actor event counts: the profile run charged one start and one profile. The content run charged one start and five posts. Both runs are `SUCCEEDED`. No run was left active.

## 11. Previous unresolved financial exposure

The original $0.50 is still reserved and unsettled. It is potential exposure, not spend. The closed retry authorization records the owner’s acceptance of that exposure and does not convert it into `settledUsd`.

## 12. New estimated, reserved, and actual expenditure

The first poll of each run stored an early `usageTotalUsd`: $0.000500 for the profile and $0.000808 for the content. A later read of the same run records, after the event counts had settled, was authoritative:

| Run | Early stored | Final `usageTotalUsd` | Approved cap |
| --- | ---: | ---: | ---: |
| `2eRN38DX7LolE8rtJ` | $0.000500 | $0.001193 | $0.10 |
| `zPNG3QwngOktI7AQP` | $0.000808 | $0.002040 | $0.40 |
| Combined | $0.001308 | $0.003233 | $0.50 |

`reviseSettledCharge` updated only those two settled executions and added the $0.001925 difference to `settledUsd`. It did not reduce the unresolved $0.50 reservation and did not touch the original rows. Both revised amounts are inside their caps, so spending was not restricted.

| Ledger field | Value |
| --- | ---: |
| Estimated, profile and content | $0.001193 and $0.002040 |
| Reserved for the new runs, then released on settlement | $0.10 and $0.40 |
| Actual new spend | $0.003233 |
| Original reservation still held | $0.50 |
| Day ceiling | $1.00 |
| Day reserved | $0.50 |
| Day settled | $0.003233 |

Account usage moved from $0.021107 to $0.024354, an increase of $0.003248. The $0.000015 above the two run totals is the same kind of small request metering seen after the rejected Phase 1F posts. It is not an additional Actor run.

## 13. Remaining free credits

Included credits remain $5.00. The usage ceiling remains $5.00. Latest monthly usage is $0.024354. Remaining included credit is $4.975646. The plan is still `FREE` and `isPaying` is still false.

## 14. Additional out-of-pocket expenditure

**₹0.** No credit was purchased, no subscription was upgraded, and billing was not enabled. The new $0.003233 and the small request metering came from included free credit.

## 15. Tests executed and results

Run before the live submissions, as separate processes:

| Suite | Result |
| --- | --- |
| `test/ugcDurableExecution.test.js` | 22 passed, including the single-use retry and the preserved unknown charge |
| `test/ugcProviders.test.js` | 9 passed, including `includeViews: false` |
| `test/ugcLiveValidation.test.js` | 4 passed, including the JSON content type |

After the live runs, the charge-revision test was added and the durable suite was run again: 23 passed. The provider suite was run again: 9 passed. `npm test` was not run because it loads the application `.env`.

The local database still has the 11 required indexes. This phase added `ugc_retry_authorization_key`.

## 16. Outstanding limitations

- The original $0.50 still has no provider run and no actual charge. It stays reserved.
- One reel returned a view count with `includeViews: false`. Carousel views and all play counts were absent. Saves, shares, and reposts were not requested and are not treated as zero.
- The account usage meter and the sum of the two run totals differ by about $0.000015.
- The first stored charges were the early run totals. The ledger now uses the later settled totals for those same run ids.
- This validation does not enable the application execution factories, feature flags, cron jobs, or admin routes.
- YouTube was not repeated. Phase 0E remains blocked.

## 17. Recommended next phase

Stop here. Do not submit another Instagram, YouTube, or Gemini call from this result.

A later phase, only with a separate owner approval, can use the verified Instagram identity `44314487500` for offline product work. That phase should leave the unresolved $0.50 reserved until Apify can show a charge for the two original executions. It should not buy credits, upgrade the plan, or rerun this validation.
