# YouTube public collection review

The backend and frontend review branches start from PRs #124 and #30 respectively. Merge those lifecycle and preview-isolation prerequisites before merging the YouTube changes. Deploy the backend first, then the frontend. Production activation is separate from merging.

## Workflow

- Registration links a YouTube channel to its creator. The administrator can disable recurring synchronization while still allowing initial collection. The onboarding dialog reviews the choice and reads verification and collection progress from the creator record.
- The existing dispatcher leases one eligible account step, including pending accounts already registered before release. It uses the durable execution engine for public profile and uploads requests. Stable channel IDs are verified and the existing unique account index protects against linking the same identity twice.
- The worker saves the uploads playlist, cycle ID, page token and page number on the account. One step retrieves at most 50 playlist entries. Ingestion deduplicates canonical video IDs and uses the existing metric and association writers. Execution keys and stored responses allow a restarted worker to resume ingestion before advancing the checkpoint.
- The adapter batches official category lookups per page and records YouTube as the source. The Content Library exposes a separate official category label and filter. Expired category data is withheld from presentation. Custom AI classification behavior retains its existing policy restrictions.
- After initial collection, the worker uses the existing 06:00 and 16:00 IST windows to set its next eligible check. Incremental discovery stops once it overlaps the previous head. A full refresh is eligible after seven days. An initial or unusually large collection can span multiple windows because only one bounded step runs per dispatcher invocation. Preview runtimes remain disconnected from provider traffic.

## Activation and checks

- Server configuration requires `YOUTUBE_API_KEY`, `UGC_YOUTUBE_PROJECT_QUOTA_VERIFIED=true`, and `UGC_YOUTUBE_PUBLIC_COLLECTION_ENABLED=true`. The key was absent from the implementation environment. Hosted credential readiness was not verified. The production dispatcher also retains its existing provider and database gates.
- Quota exhaustion defers the same checkpoint. Invalid tokens can restart the scan twice under new request keys. Ambiguous or timed-out submissions are held for review instead of resubmission. Reaching the page ceiling produces partial status. An archive, pause, or deletion lock prevents the next step. Deletion removes the account's checkpoint.
- A disposable MongoDB test covered verification, a two-page backfill, quota failure and recovery, category persistence, seven new uploads across a scheduled scan and its overlap page, deduplication, synchronization OFF, and archive exclusion. The full UGC regression run before the final category-filter and discovery refinements passed 578 of 604, with the same 26 failing test names as the prior isolation baseline. The refinements passed focused checks. Frontend unit and UI suites passed 306 and 198 respectively. The production build and changed-file application lint passed.
- Browser review used a synthetic YouTube profile with a missing subscriber count, 51 collected videos, and an in-progress collection state. It did not connect to the production API.
