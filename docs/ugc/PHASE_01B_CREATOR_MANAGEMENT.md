# Phase 1B — Creator management

Status: **CONDITIONAL PASS**. Creator and platform-account management works in the isolated UGC worktrees. It is not production-ready.

Verification date: 30 November 2026.

No Apify, YouTube, or Gemini request was sent. No production or Atlas database was opened. No administrator record was changed. UGC activation flags in the gitignored `.env` remain `false`. `UGC_GEMINI_MODEL` remains `gemini-3.6-flash`. Phase 0E remains blocked. Phase 1C was not started.

## 1. Executive summary

Administrators with the `ugc` section can keep a directory of creators and link Instagram profiles or YouTube channels to them. A platform account belongs to one creator. Archived accounts keep that reservation. The module stores no follower counts, no content, and no AI fields.

The API refuses creator routes before any database read while `UGC_ENABLED` is not exactly `true`. Uniqueness was proven on a disposable in-memory MongoDB. Deploying the models does not create indexes on Atlas, because remote `autoIndex` stays off.

## 2. Database architecture

The module uses the existing Mongoose connection. It does not open a second pool. Two collections were added:

| Model | Collection |
| --- | --- |
| `UgcCreator` | `ugc_creators` |
| `UgcCreatorAccount` | `ugc_creator_accounts` |

No content, metric, classification, or job collection was added.

### Creator fields

`displayName` (required, 1–120), optional `organizationName` (160) and `notes` (2,000), `status` (`active` or `archived`), `archivedAt`, `archivedBy`, `createdBy`, `updatedBy`, `createdAt`, `updatedAt`.

Email, phone, and address are not collected.

### Account fields

`creatorId`, `platform` (`instagram` or `youtube`), nullable string `platformAccountId`, nullable `handle`, `canonicalProfileUrl`, `normalizedAccountKey`, `status`, `identityStatus` (`pending_verification` or `verified`), `syncStatus` (`never_synced` only), `lastSyncedAt`, archive and audit fields, timestamps.

The HTTP API never accepts a platform account id or a verified identity from the client. New links stay `pending_verification` with a null platform account id. A numeric id is rejected by the schema setter so a JavaScript number cannot be stored.

## 3. Index definitions

Declared on the schemas and repeated in `scripts/ensureUgcCreatorIndexes.js`:

| Name | Keys | Rule |
| --- | --- | --- |
| `ugc_creators_status_name` | `status`, `displayName`, `_id` | Directory sort and status filter |
| `ugc_accounts_creator` | `creatorId`, `status`, `platform` | Accounts for one creator |
| `ugc_accounts_platform_normalized_key` | `platform`, `normalizedAccountKey` | Unique, including archived accounts |
| `ugc_accounts_platform_verified_id` | `platform`, `platformAccountId` | Unique only when `identityStatus` is `verified` and the id is a string |

The verified-id index does not exclude archived accounts. Archiving does not free a platform identity.

Search is an escaped, length-capped case-insensitive substring on display name and organization. It is not a text index, Atlas Search, or a regular expression supplied by the client. Page size defaults to 20 and cannot exceed 100. Sort is `displayName` then `_id`.

### Provisioning

Remote `autoIndex` remains forced off unless `ALLOW_REMOTE_AUTO_INDEX=1`. Loading these models on Vercel does not build indexes.

The script refuses to run unless `UGC_INDEX_APPLY=1`, refuses every remote URI, requires `--database` to match the URI, checks for duplicate keys before creating indexes, and calls `createIndex` only. It does not call `syncIndexes()` and it does not drop indexes.

```text
UGC_INDEX_APPLY=1 node scripts/ensureUgcCreatorIndexes.js --database <name>
```

Run that only against an approved isolated database. It was not run against Atlas or the gitignored `.env` database.

## 4. Identity normalization

URLs are parsed with the standard URL parser. Validation does not fetch the URL or follow redirects.

Accepted hosts are `instagram.com`, `www.instagram.com`, `m.instagram.com`, `youtube.com`, `www.youtube.com`, and `m.youtube.com`. HTTPS is required. Credentials, non-443 ports, and other hostnames are rejected. Posts, Reels, videos, and Shorts are rejected.

| Input | Normalized key |
| --- | --- |
| Instagram profile | `instagram:handle:{lowercase username}` |
| YouTube `/@handle` | `youtube:handle:{lowercase handle}` |
| YouTube `/channel/UC…` | `youtube:channel:{channel id, case preserved}` |
| YouTube `/c/name` | `youtube:c:{lowercase name}` |
| YouTube `/user/name` | `youtube:user:{lowercase name}` |

Host, trailing-slash, and query-string variants of the same form share a key. Different YouTube forms do not. `@example`, `/channel/UC…`, and `/c/example` stay distinct until a later phase resolves them through YouTube. This phase does not claim those URLs are the same channel. A syntactically valid URL does not mean the account exists or is public.

Instagram dots are preserved. `example.name` is not merged with `examplename`. Non-ASCII handles are rejected until an explicit rule exists.

## 5. API contract

Namespace: `/api/admin/ugc`.

`GET /status` still uses admin authentication and the `ugc` section, and it still returns the disabled payload without requiring `UGC_ENABLED`.

Creator routes use this order: `requireUgcEnabled`, `requireAdmin`, `requireAdminSection('ugc')`. A disabled request returns 403 `ugc_disabled` and does not read MongoDB, including the admin lookup.

| Method and path | Success |
| --- | --- |
| `GET /creators` | 200 `{ creators, page, limit, total }` |
| `POST /creators` | 201 `{ creator }` |
| `GET /creators/:creatorId` | 200 `{ creator }` |
| `PATCH /creators/:creatorId` | 200 `{ creator }` |
| `POST /creators/:creatorId/archive` | 200 `{ creator, unchanged }` |
| `POST /creators/:creatorId/restore` | 200 `{ creator, unchanged }` |
| `GET /creators/:creatorId/accounts` | 200 `{ accounts, page, limit, total }` |
| `POST /creators/:creatorId/accounts` | 201 `{ account }` |
| `PATCH /creators/:creatorId/accounts/:accountId` | 200 `{ account }` |
| `POST /creators/:creatorId/accounts/:accountId/archive` | 200 `{ account, unchanged }` |
| `POST /creators/:creatorId/accounts/:accountId/restore` | 200 `{ account, unchanged }` |

Writable creator fields are `displayName`, `organizationName`, and `notes`. Writable account field is `profileUrl`. Audit ids come from the authenticated admin. Unknown fields return 400 `unknown_field`. Invalid ids return 400 `invalid_id`. A duplicate normalized account returns 409 `duplicate_account`. An account id that is not owned by the creator in the path returns 404 `account_not_found`. Unexpected failures return 500 `ugc_error` without a stack trace or a MongoDB message.

List filters are `q`, `status` (`active`, `archived`, or `all`; default `active`), `platform` (`instagram` or `youtube`), `page`, and `limit`. Platform filtering uses distinct creator ids, so two accounts do not list the creator twice.

Each account includes `identityStatus`, `syncStatus: never_synced`, `lastSyncedAt: null`, `availableForSync: false`, and `effectivelyActive`. `effectivelyActive` is true only when both the creator and that account are active. `availableForSync` stays false because synchronization is not implemented.

## 6. Archive and restore

Archive sets status, `archivedAt`, and `archivedBy`. It does not delete the row or its accounts. Repeating archive or restore is idempotent and does not rewrite the original timestamp.

Restoring a creator does not restore accounts that were archived on their own. An archived creator cannot receive a new account. An archived account must be restored before its URL can be edited. A verified identity cannot be edited through this API.

## 7. Frontend

`/ugc-admin` keeps Overview and adds Creators. The current admin sidebar is unchanged.

The directory has search, status, platform, pagination, and an empty, loading, and error state. Add Creator collects a name, optional organization, notes, and optional profile URLs. The creator is saved first. If a later account link fails, the page says the creator was saved and names the account error. It does not show a complete-success message. The detail view edits the creator, links and edits accounts, and archives or restores each record. Verification is shown as pending. There is no Sync button, chart, follower count, or AI label.

The browser does not decide authorization. The disabled Creators tab does not call the creator API.

## 8. Authorization and security

Missing and invalid tokens return 401. An admin without `ugc` returns 403 `section_forbidden`. A super admin still passes the existing section gate. That bypass was not changed, and the module flag still blocks creator routes.

Client-supplied `createdBy`, `status`, `platformAccountId`, and `identityStatus` are rejected. Query keys outside the allowlist are rejected. Search text is escaped before it becomes a regular expression. Account routes load the account with both `_id` and `creatorId`.

## 9. Tests

| Suite | Result | Database |
| --- | --- | --- |
| `test/ugcProfileUrl.test.js` | 3 passed | None |
| `test/ugcCreatorManagement.test.js` | 9 passed | Disposable MongoDB Memory Server |
| `test/ugcAdminFoundation.test.js` | 6 passed | None. Admin lookup is stubbed |
| Instagram, YouTube, and Gemini feasibility | 29 passed | None |
| `UgcAdminPage.ui.test.jsx` and `UgcCreatorsPage.ui.test.jsx` | 11 passed | Mocked API |
| Frontend `npm run build` | Passed | None |

The creator suite covers authentication, the disabled flag with no admin or creator query, section denial, create, update, unknown fields, invalid ids, multiple accounts, duplicate keys, archived identity reservation, relationship mismatch, search, filters, pagination, regex escaping, archive, restore, and the remote-index refusal.

Verified platform-id uniqueness was inserted through the model on the memory server and rejected with MongoDB code 11000. That is real index enforcement on a disposable database. It is not Atlas.

The backend WhatsApp suite and any test that calls Apify, YouTube, Gemini, or Atlas were not run. The creator screens were not opened against the deployed API, because these routes are not deployed and the build's API base points at that deployment.

## 10. Existing application impact

Existing admin, student, CRM, counselling, predictor, chatbot, WhatsApp, and support-email routes were not rewritten. `server.js` now mounts `/api/admin/ugc` without wrapping every UGC route in `requireAdmin` first. The router applies that gate itself. Status behavior is covered by the Phase 1A tests. No cron, provider client, or production admin grant was added.

`node --check server.js` passed. The production server was not started.

## 11. Actual expenditure

**$0.**

## 12. Outstanding blockers

1. Do not set `UGC_ENABLED=true` in a shared environment until the owner accepts that super admins pass the section gate.
2. Create the four indexes with the explicit script on an approved database before creator writes are enabled there. A deploy will not create them.
3. Phase 1C must resolve YouTube `@handle`, `/channel/UC…`, `/c/`, and `/user/` forms before those can be treated as one channel. This phase cannot do that without calling YouTube.
4. Platform account ids remain unverified. No live existence or public-account check exists.
5. The main admin sidebar does not link to `/ugc-admin`.
6. The full existing application suite was not rerun.

## 13. Verdict

**CONDITIONAL PASS**

The creator module meets the Phase 1B behavior checks in the isolated worktrees and on a disposable database. The condition is that shared-database indexes are not provisioned, super-admin activation is not approved, and YouTube identity reconciliation remains future work. This is not a production deployment and not a pass for Phase 0E.

Phase 1C should not start until the owner asks for account verification.
