# YouTube analytics approval application

Draft only. This form has not been submitted, audited, or approved. It is not a production deployment.

Prepared: 2 December 2026.

Form: [YouTube API Services - Audit and Quota Extension Form](https://support.google.com/youtube/contact/yt_api_form).

## Request

| Field | Draft value |
| --- | --- |
| Reason | The published form is the YouTube API Services audit and quota extension form. This draft is a compliance audit and does not request a quota increase. The live form's exact dropdown labels were not copied from a submission. If the form requires a different audit label, the owner must select that label. Do not invent one here. |
| API client name | GuideXpert UGC Analytics |
| Google Cloud project ID | `guidexpert-ugc` |
| Google Cloud project number | Missing. The owner must copy the numeric project number from the Cloud Console welcome card. |
| Organization legal name | Missing. Do not invent a registered name. If the owner applies as an individual, the form asks for "self". |
| Primary contact name, email, and phone | Missing. |
| Technical contact | Missing. |
| Organization website | Missing. No production URL is recorded for this client. |
| Google Ads customer IDs | Not applicable on current evidence. Leave blank unless the owner confirms an ads account. |
| Demo login | Missing. The local preview is not a public demonstration account. |
| Screencast | Missing. The form requires an end-to-end screencast when a demo login is not available. |

## Intended users

Internal GuideXpert operators reviewing public creator accounts. Creators do not sign in with YouTube, and the client does not request creator OAuth.

## Business purpose

The client is an internal influencer analytics workspace. It is intended to show public YouTube and Instagram profile and content statistics, compare public creators, and later classify public content. It does not upload videos, post comments, sell YouTube data, or estimate advertising revenue.

## Public-data collection

Access model: Non-Authorized Data. The client uses an API key for the YouTube Data API v3. It does not use user credentials.

Three separate YouTube reads have already been completed. None of them is an audit acceptance, and none of them authorizes derived metrics or storage beyond 30 calendar days.

### 30 November 2026 — feasibility read

Phase 0D called `channels.list`, `playlistItems.list`, and `videos.list` once each for `@adityamusic` (`UCNApqoVYJbYSrni4YsbXzyQ`). The documented cost was 3 shared units. The responses were normalized for the feasibility report and were not written to MongoDB. Cloud Console remaining quota was not read. The record is `docs/ugc/PHASE_00D_YOUTUBE_FEASIBILITY.md`.

### 30 November 2026 — local validation write

Phase 1F called the same three methods again for the same channel. The normalized channel and five videos were written to the local validation database `mongodb://127.0.0.1:27018/ugc_validation`. The execution ledger records 3 shared units and a known dollar charge of $0. That stored sample is the observation currently available to the local workspace. It is not the 2 December observation. The record is `docs/ugc/PHASE_01F_LIVE_PROVIDER_VALIDATION.md`.

### 2 December 2026 — controlled live check

Phase 6B.1 called `channels.list`, `playlistItems.list` for at most five items, and `videos.list` for those ids. All three responses were HTTP 200. The confirmed cost was 3 shared units. Those responses were not written to MongoDB. The execution lock is completed and must not be run again. Remaining project quota was not re-read from Cloud Console. The record is `docs/ugc/PHASE_06B1_YOUTUBE_LIVE_SYNC_PREPARATION.md`.

## API methods

| Method | Quota | Planned use |
| --- | --- | --- |
| `channels.list` | 1 shared unit | Public channel identity and current statistics |
| `playlistItems.list` | 1 shared unit | Latest uploads page, maximum 5 items, no page token |
| `videos.list` | 1 shared unit | Metadata and statistics for those ids |

`search.list`, comments, captions, and media downloads are not part of this request.

Expected volume for the current design is one three-request refresh per tracked channel, not an open-ended crawl. A daily project-wide forecast is missing because the owner has not set the number of channels that would be refreshed. The default project quota shown at verification was 10,000 shared units. This draft does not ask to raise it.

## Requested Analytics & Reporting permissions

The draft asks for the Analytics & Reporting use case, limited to public data:

- Creator comparison of public channels, without an overall winner and without cross-platform engagement ranking.
- Engagement calculations that are labeled as calculated from public view, like, comment, and subscriber counts, and are not presented as YouTube's own scores.
- Content categorization that is labeled as GuideXpert's classification and does not replace `videoCategories`.
- Storage of statistical fields for up to 36 calendar months if YouTube accepts that part of the amendment.

Titles, descriptions, and names would stay on the 30-day refresh or deletion rule even if statistical retention is accepted.

Brand-suitability planning is a possible later use. This draft does not request post-campaign brand-safety claims.

## Data security

The API key remains in the server environment. It is not sent to the browser. Operational responses do not include the key. Browser requests cannot turn derived analytics or extended retention on.

## Refresh and deletion

The implemented server rules are:

- A YouTube statistic or metadata field is due 30 calendar days after the retrieval time stored on that snapshot. Extended retention is calculated only for statistical fields, and only when a server-side approval record sets it. Titles, descriptions, and names stay on 30 days.
- Metric snapshots are inserted once per source execution. A later observation does not rewrite an earlier snapshot's retrieval time. The immutability helper rejects a proposed change; it is not a database trigger.
- Operational analytics, content, comparison, and synchronization-overview responses omit an expired YouTube snapshot. Instagram rows are not removed by this rule. Raw provider counts that are still inside 30 days can be returned. Averages, ratios, growth, rankings, and calculated comparison differences stay withheld until approval is recorded.
- A dry-run cleanup service can list expired YouTube rows and can delete a bounded batch on a disposable database. It refuses the persistent validation database. It is not scheduled, and it was not executed there. No TTL index was added.
- A deletion request can be recorded by an authenticated UGC administrator. It stores a 7-calendar-day deadline. Processing is blocked: the registering administrator is not treated as the YouTube channel owner, and a public handle is rejected. The service does not call YouTube and refuses the persistent validation database. There is no public deletion form.
- A cleanup handler exists at `/api/cron/ugc-retention-cleanup`. It uses the existing cron secret and returns `cleanup_not_activated` unless `UGC_RETENTION_CLEANUP_ENABLED` is exactly `true`. It is not listed in `vercel.json`.

The persistent validation database was not cleaned or deleted in this phase. Copies in the execution lock, phase documents, logs, and backups are outside that database and are not removed by these services.

## Privacy policy

Missing. The form requires screenshots of a privacy policy that explains YouTube API data, links to Google's privacy policy, and explains deletion. No public privacy-policy URL is recorded here.

## Demonstration material

Missing. Useful later screenshots are the YouTube workspace, the comparison page, the disabled synchronization page, and the genre page in its unavailable state. They must show the approval-pending states rather than a claim that YouTube has approved derived metrics.

## Outstanding limitations

- The audit has not been submitted or accepted.
- Derived analytics and extended retention stay off.
- Live ingestion of the 2 December observation has not been performed.
- Production synchronization is disabled.
- Retention cleanup is not scheduled.
- Deletion processing is blocked until channel-owner verification exists.
- Tracked Phase 0D and Phase 1F documents still contain provider statistics, including in Git history.
- The project number, legal name, contacts, public URL, privacy policy, demo access, and screencast are not available in this repository.
