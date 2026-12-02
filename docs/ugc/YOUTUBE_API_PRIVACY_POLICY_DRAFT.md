# Draft privacy notice for GuideXpert UGC Analytics

Draft only. This is not an approved legal policy, it is not published, and it has not had legal review.

Prepared: 2 December 2026.

Missing, and not invented here:

- Organization legal name.
- Registered address.
- Contact email.
- Legal representative.
- Production website.
- Public privacy-policy URL.
- Public deletion-form URL.

## YouTube API Services

The internal UGC Analytics workspace uses YouTube API Services to read public channel and video data with an API key. Creators do not sign in with YouTube. The client does not request creator OAuth. This is non-authorized public-data access.

The intended business purpose is an internal review of public creator accounts: current public statistics, later comparison, and later content categorization if YouTube accepts those uses. YouTube has not accepted derived metrics or extended storage. Those features stay off.

Use of YouTube data is also subject to the [YouTube Terms of Service](https://www.youtube.com/t/terms). Google's privacy policy is at [https://policies.google.com/privacy](https://policies.google.com/privacy).

## What is collected

Public channel identity, public video identity, titles and descriptions returned by the API, publication times, durations, and public statistics such as views, likes, comments, and subscriber counts. The subscriber count is the API value. It is not treated as an exact audience measurement when the API rounds it.

Operator-entered creator names are separate from YouTube API data.

## Storage, refresh, and retention

API data is stored on GuideXpert servers for the internal workspace. The implemented rule keeps YouTube API data for 30 calendar days from the original retrieval time. A later read does not move an older snapshot's retrieval time. Expired YouTube rows are omitted from operational responses. A cleanup service can delete dated expired YouTube rows on a disposable database. That service is not on the production schedule. The activation flag defaults off.

Titles, descriptions, names, and API identifiers follow the 30-day rule. Extended statistical retention is not enabled.

Some copies remain outside the database, including feasibility documents and the completed execution lock. Their removal is prepared and has not been executed. See `YOUTUBE_EXTERNAL_DATA_RETENTION_RUNBOOK.md`.

## Deletion requests

An administrator can record a request to delete stored GuideXpert copies of API data. The request records a 7-calendar-day deadline. Processing does not run, because the product cannot verify that the requester is the YouTube channel owner. The administrator who registered the creator is not that owner. A public handle is not accepted as proof.

Deleting stored GuideXpert data would not delete the channel, videos, or statistics held by YouTube.

There is no public deletion form.

## Other processors

YouTube API Services are provided by Google. Instagram collection, when used, is a separate provider and is not part of this YouTube notice. No additional subprocessors are named here because a legal entity and a hosting agreement were not supplied for this draft.

## Security

The API key stays in the server environment. Browser requests cannot turn derived analytics or extended retention on. Operational YouTube responses withhold unapproved calculations. Production synchronization is disabled.

## Contact

Missing. The owner must supply the contact method before this draft can be published.
