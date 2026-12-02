# YouTube external data retention runbook

Updated: 2 December 2026.

This runbook prepares redaction. It does not perform it. The completed execution lock was not modified. Git history was not rewritten. Backups were not deleted.

## What must remain

For each completed YouTube read, keep:

- Attempt or execution identifier.
- Execution status.
- Request count.
- Confirmed quota units.
- Original execution or retrieval timestamp.
- Whether the read wrote to the database.

Remove provider payloads when the retention deadline has passed: titles, descriptions, handles, channel and video ids, durations, and statistics.

## Deadlines

| Copy | Retrieval clock | Standard deadline | Git |
| --- | --- | --- | --- |
| Phase 0D feasibility report | Calendar date 30 November 2026. No single machine timestamp is stored for that read | 30 December 2026 | Tracked. History already contains the file |
| Phase 1F validation report | Stored observation times on 30 November 2026 | 30 December 2026 | Tracked. History already contains the file |
| Phase 6B.1 lock `.ugc-validation/youtube-operational-sync-6b1.json` | `2026-12-02T15:25:25.639Z` | `2027-01-01T15:25:25.639Z` | Gitignored. Not in the index |
| Phase 6B.1 preparation document | Same 2 December retrieval | `2027-01-01T15:25:25.639Z` | Untracked. A commit before redaction would put the statistics into history |

## Procedure, when the owner approves it

1. Copy the operational evidence listed above into a short redacted record.
2. Remove the observation payloads from the working-tree documents.
3. Leave the lock's `attemptId`, `status`, request count, quota counters, retrieval timestamp, and `writesDatabase` value.
4. Do not delete the lock. Deleting it would allow another live command to claim the same attempt.
5. Do not run `git filter-repo` or any history rewrite unless the owner approves a separate history-remediation change.
6. Do not delete disk backups, Vercel artifacts, or log drains from this repository. Those locations were not inventoried beyond the working tree.
7. After 30 December 2026, the tracked Phase 0D and Phase 1F documents are past the standard deadline even if the working tree is redacted, because Git history still holds them. That needs an explicit history decision.
8. After `2027-01-01T15:25:25.639Z`, the 2 December lock and Phase 6B.1 document need the same payload removal.

## What this phase did

No file in the table above was edited. No backup was opened. No commit was created.
