# Phase 6E.2 — Local live recurring pilot

Status: ACTIVE — WAITING FOR ELIGIBLE SLOT. Authorization `6b114c6fb156551f2fae2945` is active. Policy `6b106667e33feb5b1b73e276` is enabled on `twice_daily_ist`. Local watcher process `60192` is running. No Actor run was submitted. Additional paid spend is ₹0.

## Permission

Administrator `6b10fbcb92d8aa236923a91e` (`admin`) is not a Super Admin. The grant now contains only `request_synchronization` and `manage_schedules`.

Audit `6b114c6eb156551f2fae293d` at `2026-12-03T11:03:10.501Z`: “Added manage_schedules. Retained request_synchronization.”

## Financial preflight

Read at `2026-12-03T11:03:11Z` from the Apify account and actor pricing endpoints. No Actor run was started.

| Check | Result |
| --- | --- |
| Account | `vridhio` (`DMESa3klvZdnInBLw`) |
| Plan | `FREE`, not paying |
| Included credits | $5 |
| Usage ceiling | $5, equal to the included credits |
| Usage | $0.006613951322281176 |
| Remaining free credit | $4.993386 |
| Active runs | 0 |
| Pricing model | `PAY_PER_EVENT` |

The planning requirement is $3.00: $1.50 new pilot exposure, $0.50 historical exposure, and a $1.00 buffer. Remaining free credit covers it. The global daily cap stays $0.50. This authorization alone uses a $1.00 account cap and a $1.00 provider allowance, which is enough for two $0.50 collections on one IST day.

## Historical exposure

Both records are unchanged:

| Execution | Reserved | Actual | Charge | Budget |
| --- | --- | --- | --- | --- |
| `6b0d9c7f6485dc04190f76d1` | $0.10 | null | unknown | unsettled |
| `6b0d9c7f6485dc04190f76d5` | $0.40 | null | unknown | unsettled |

The authorization stores those ids and $0.50. `phase-6e-instagram-recurring-pilot` was not issued.

## Authorization and policy

| Field | Value |
| --- | --- |
| Key | `phase-6e2-instagram-twice-daily-pilot` |
| Id | `6b114c6fb156551f2fae2945` |
| Expires | `2026-12-10T11:03:11.591Z` |
| Remaining occurrences | 3 profile, 3 content |
| Continuation | false, so the first completed occurrence pauses new ones |
| Policy | `6b106667e33feb5b1b73e276`, enabled, not paused, `twice_daily_ist` |

## Launcher

Process `60192` is `node scripts/ugcLocalPilotWatch.js --arm --approve phase-6e2-local-pilot`. The heartbeat at `2026-12-03T11:03:29.611Z` returned `daily_collection_limit`, created 0, and submitted false. No synchronization or provider execution was created after issuance.

This IST day already has two full collection starts, including the one completed at `2026-12-03T06:48:56.374Z`. The open afternoon window is refused. The next eligible collection is `2026-12-04T00:30:00.000Z`, 4 December 2026 at 06:00 IST. The process must stay running until then. A sleeping Mac or a stopped process does not fire the interval, and a closed window is not caught up.

Pause new reservations:

`node scripts/ugcLocalPilotWatch.js --pause --approve phase-6e2-local-pilot`

Stop the process:

`node scripts/ugcLocalPilotWatch.js --stop --approve phase-6e2-local-pilot`

Restart:

`node scripts/ugcLocalPilotWatch.js --arm --approve phase-6e2-local-pilot`
