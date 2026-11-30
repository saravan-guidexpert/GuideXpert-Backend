# UGC index verification and deployment runbook

This runbook lists the creator, account, execution, budget, content, metric-snapshot, synchronization, and charge-revision indexes the UGC module requires. It does not apply them. The scripts were not run against Atlas or against the persistent local validation database in Phase 2C.

Remote Mongoose `autoIndex` stays off unless `ALLOW_REMOTE_AUTO_INDEX=1`. A remote database therefore does not receive these indexes from application startup. Apply them only to an approved database, with a separate owner decision, before any live provider execution.

## Safety rules

The index scripts refuse to connect unless all of the following are true:

- `UGC_INDEX_APPLY=1`
- `MONGODB_URI` is a local URI (`localhost`, `127.0.0.1`, or an in-memory server)
- `--database` is present and equals the database name in that URI

A `mongodb+srv://` URI is refused with `remote_refused` even when `UGC_INDEX_APPLY=1`. Importing a script does not connect and does not load `.env`. `dotenv` runs only when the file is executed as the main module.

The scripts do not drop indexes and do not call `syncIndexes()`. If an index of the same name exists with a different key, uniqueness, or partial filter, the script throws `index_mismatch` and leaves it unchanged. If existing account rows contain duplicate normalized keys or duplicate verified platform ids, or existing executions contain duplicate idempotency keys, the script throws `duplicate_keys` and creates nothing further. Stop and resolve the data before retrying. Do not drop the index to force the script through.

## Commands

Run creator indexes first, then execution and budget indexes, then content and snapshot indexes. Use the same local database name in the URI and in `--database`.

```bash
UGC_INDEX_APPLY=1 node scripts/ensureUgcCreatorIndexes.js --database <local-database-name>
UGC_INDEX_APPLY=1 node scripts/ensureUgcExecutionIndexes.js --database <local-database-name>
UGC_INDEX_APPLY=1 node scripts/ensureUgcContentIndexes.js --database <local-database-name>
UGC_INDEX_APPLY=1 node scripts/ensureUgcSyncIndexes.js --database <local-database-name>
```

Do not point `MONGODB_URI` at Atlas for these commands.

## Verification

After a local apply, compare `db.collection.indexes()` with the names below. A matching run prints either the created names or that the indexes already match. No index should be reported as changed.

| Collection | Index | Keys | Constraint |
| --- | --- | --- | --- |
| `ugc_creators` | `ugc_creators_status_name` | `status`, `displayName`, `_id` | non-unique |
| `ugc_creator_accounts` | `ugc_accounts_creator` | `creatorId`, `status`, `platform` | non-unique |
| `ugc_creator_accounts` | `ugc_accounts_platform_normalized_key` | `platform`, `normalizedAccountKey` | unique, including archived accounts |
| `ugc_creator_accounts` | `ugc_accounts_platform_verified_id` | `platform`, `platformAccountId` | unique only when `identityStatus` is `verified` and `platformAccountId` is a string |
| `ugc_provider_executions` | `ugc_executions_idempotency` | `idempotencyKey` | unique |
| `ugc_provider_executions` | `ugc_executions_poll` | `status`, `nextPollAt` | non-unique |
| `ugc_provider_executions` | `ugc_executions_lease` | `status`, `leaseExpiresAt` | non-unique |
| `ugc_provider_executions` | `ugc_executions_provider_run` | `provider`, `providerRunId` | unique only when `providerRunId` is a string |
| `ugc_provider_executions` | `ugc_executions_account` | `accountId`, `createdAt` descending | non-unique |
| `ugc_provider_executions` | `ugc_executions_active_operation` | `accountId`, `operation` | unique while status is `queued`, `submitting`, `submitted`, `running`, `ambiguous_submission`, or `timed_out` |
| `ugc_budget_days` | `ugc_budget_days_provider` | `dayKey`, `provider` | unique |
| `ugc_content` | `ugc_content_platform_id` | `platform`, `platformContentId` | unique |
| `ugc_content` | `ugc_content_owner` | `platform`, `ownerPlatformAccountId`, `publishedAt` descending | non-unique |
| `ugc_content` | `ugc_content_published` | `platform`, `contentType`, `publishedAt` descending | non-unique |
| `ugc_content_associations` | `ugc_content_association_account` | `accountId`, `contentId` | unique |
| `ugc_content_associations` | `ugc_content_association_creator` | `creatorId`, `publishedAt` descending, `contentId` | non-unique |
| `ugc_content_associations` | `ugc_content_association_account_published` | `accountId`, `publishedAt` descending | non-unique |
| `ugc_account_metric_snapshots` | `ugc_account_snapshots_execution` | `sourceExecutionId`, `accountId` | unique |
| `ugc_account_metric_snapshots` | `ugc_account_snapshots_history` | `accountId`, `observedAt` descending | non-unique |
| `ugc_content_metric_snapshots` | `ugc_content_snapshots_execution` | `sourceExecutionId`, `contentId` | unique |
| `ugc_content_metric_snapshots` | `ugc_content_snapshots_history` | `contentId`, `observedAt` descending | non-unique |
| `ugc_ingestions` | `ugc_ingestions_execution` | `executionId` | unique |
| `ugc_ingestions` | `ugc_ingestions_claim` | `status`, `claimExpiresAt` | non-unique |
| `ugc_sync_policies` | `ugc_sync_policies_account` | `accountId` | unique |
| `ugc_sync_policies` | `ugc_sync_policies_due` | `enabled`, `nextEligibleAt` | non-unique |
| `ugc_synchronizations` | `ugc_synchronizations_active` | `accountId` | unique while status is `pending`, `processing`, `awaiting_provider`, or `awaiting_ingestion` |
| `ugc_synchronizations` | `ugc_synchronizations_history` | `accountId`, `createdAt` descending | non-unique |
| `ugc_synchronizations` | `ugc_synchronizations_lease` | `status`, `claimExpiresAt` | non-unique |
| `ugc_charge_revisions` | `ugc_charge_revisions_key` | `revisionKey` | unique |
| `ugc_charge_revisions` | `ugc_charge_revisions_recovery` | `executionId`, `status` | non-unique |

`dayKey` is the UTC date `YYYY-MM-DD` taken from the reservation clock. Content identity is the platform plus the provider content id. A metric snapshot is unique for one source execution and one account or content row, so replaying that execution does not append another observation.

## What this runbook does not authorize

Applying these indexes on Atlas, setting `ALLOW_REMOTE_AUTO_INDEX`, enabling `UGC_ENABLED`, or starting a provider. Those remain separate owner decisions.
