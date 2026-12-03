# Phase 6B.5 — Independent Instagram synchronization authorization

Updated: 3 December 2026.

Local verdict: **PASS**.

One authorized synchronization completed. The profile run and the content run both succeeded, ingestion stored a new account observation and refreshed the five known items, and the local Instagram workspace reads those observations. The historical $0.50 reservation is unchanged. No second Actor run was submitted. This is not production activation.

## Live execution

Command, run once:

```bash
node scripts/ugcInstagramAuthorizedSync.js --execute --approve phase-6b5-instagram-one-profile-latest-5
```

Result: `completed` in about 35 seconds. Exit code 0.

Preflight before any Actor submission:

| Check | Result |
| --- | --- |
| Database | `127.0.0.1`, database `ugc_validation` |
| Apify account | `vridhio` (`DMESa3klvZdnInBLw`) |
| Plan | `FREE`, `isPaying` false, base price $0 |
| Included credits and ceiling | $5.00 and $5.00 |
| Usage before the runs | $0.000045 |
| Remaining included credit | $4.999955, above the $1.00 gate |
| Active Actor runs | 0 |
| Current Actor pricing | `PAY_PER_EVENT` |
| Existing Phase 6B.5 authorization | none |
| Phase 1F.2 retry | closed, both uses 0 |
| Historical exposure | $0.50 reserved, both actual charges null |

The profile run was `tJSighgeug3Rm60O2`. It returned platform account `44314487500`. The content run `EBci10952wC7zRnqi` was submitted only after that match and a second credit read. Five items were returned. No fallback and no resubmission occurred.

## Dashboard

The local workspace at `http://127.0.0.1:5179/ugc/admin/instagram` shows the new observation, not a hardcoded sample:

| Field | Previous observation `2026-11-30T16:13:51.872Z` | Current observation `2026-12-02T18:41:50.174Z` |
| --- | ---: | ---: |
| Followers | 645 | 642 |
| Following | 397 | 395 |
| Provider-reported posts | 10 | 10 |

Collected content remains 5 of the provider-reported 10. That is not complete account coverage. All five were already known, so discovered content is empty and refreshed content is the same five ids. Four are owned and one reel is collaborator-associated.

| Content | Likes | Comments | Views |
| --- | ---: | ---: | --- |
| Reel `3930219418973018757` | 432 | 10 | 14,892, previously 14,879 |
| Carousel `3852770523017738323` | 120 | 7 | missing |
| Carousel `3884461590116686563` | 117 | 2 | missing |
| Carousel `3938121287152486105` | 96 | 3 | missing |
| Carousel `3941108712640382891` | 89 | 2 | missing |

Follower change is −3 and following change is −2 between the two stored observations. The content observation time is `2026-12-02T18:42:16.726Z`. YouTube rows were not rewritten; their observation time remains `2026-11-30T15:55:45.468Z`.

Synchronization history shows one Instagram row, status `completed`, scope `full`. The row's stored completion clock equals its start clock because the runner freezes its clock at the beginning. The execution and snapshot timestamps above are the retrieval times. Production synchronization remains disabled, and the page still has no refresh action.

Screenshots: `docs/ugc/screenshots/phase-06b5/instagram-dashboard.png` and `docs/ugc/screenshots/phase-06b5/synchronization.png`.

Creators lists the two validation records. Comparisons loads from stored metrics and does not call a model. Content library includes the five Instagram ids and the five YouTube videos.

## Financial report

| Item | Value |
| --- | --- |
| Preflight usage | $0.000045 |
| Profile run | `tJSighgeug3Rm60O2`, final `usageTotalUsd` $0.001193 |
| Content run | `EBci10952wC7zRnqi`, final `usageTotalUsd` $0.002040 |
| Combined final provider charge | $0.003233 |
| Usage after the runs | $0.003287 |
| Remaining included credit | $4.996713 |
| Plan after the runs | `FREE`, ceiling still $5.00 |
| New authorization | `phase-6b5-instagram-operational`, closed, reason `completed`, both uses 0 |
| 2 December ledger | reserved $0, settled $0.003233 |
| 30 November ledger | reserved $0.50, settled $0.003233 |
| New unknown charges | none |

The first profile poll stored $0.000500. The completed run record is $0.001193. `applyChargeRevision` with key `phase-6b5-profile-final-usage` raised only that new execution to $0.001193. It did not change either historical failed execution. Those remain `actualUsd` null and `chargeState` unknown.

Paid expenditure for this run is ₹0. The small increase came from included free credit.

## Preservation

The closed Phase 1F.2 authorization, the completed YouTube lock, and the stopped Gemini lock were not modified. YouTube content count remains 5 and YouTube consumed quota remains 3. Gemini `actualBilledUsd` remains null and the preserved reservation remains $0.025821. `.env`, `vercel.json`, and cron configuration were not changed.

## Tests after the run

Synchronization, ingestion, analytics, and durable execution: 54 passed, 0 failed. They used disposable databases.

## Preparation that remains in force

The authorization cannot be issued again while the closed record exists. The command now stops before an Actor submission when an authorization is already present, the historical exposure has changed, or the Actor pricing model is not `PAY_PER_EVENT`. A failed profile does not submit content. Do not run the command again.
