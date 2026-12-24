# Afterframe resource audit

24 December 2026 · API, web, shared libraries, standalone anime service, build and deployment

## What changed

| Area | Finding | Change and check |
| --- | --- | --- |
| Account sync | A refresh made eight reads with a full response and seven with an unchanged response. | Combined session, recovery, storage and revision summaries. A local statement counter now reports four and three respectively. The session touch is a separate, occasional write. The validator still includes notification content and revisions. |
| Library ordering | PostgreSQL sometimes sorted full JSON rows on disk despite the sequence index. | Fetch the sequence and sort references in the array already returned by the driver. A 7,336-row synthetic comparison matched the original order, including updated rows. SQLite retains rowid order. |
| Storage limits | Checking growth could sum every library value on a playback save. | Maintain row counts and UTF-8 bytes transactionally. Keep notifications outside the quota. Imports, account refreshes, completion and playback use the same totals. |
| Imports | Every batch downloaded existing library values and versions, then returned the entire library. | Look up only requested keys, including deleted entries' revisions. New clients request the library only with the last batch. The default response still works with older clients. |
| Metadata | Idle ticks ran two cleanup queries, and refreshes transferred expired JSON. | Trim memory on idle ticks. Keep disk cleanup for active periods and after 500 accumulated writes. Read stale data on provider failure. Preserve cached nulls. |
| Budget accounting | Separate bucket writes could partially succeed before a retry. | Write the affected counters atomically. Prune old buckets once per UTC day per process when writes occur. Preserve all thresholds. |
| CineSrc | A confirmed pause could produce 50 position requests in ten seconds. | Five in ten seconds while paused. Playback messages wake the fast poller. Startup, stall detection and backup rotation remain enabled. |
| Airing schedule | A hidden tab refreshed the schedule and rerendered the clock. | Suspend the timer while hidden and catch up once if due. Build the saved-title filter only when used. |
| Offline reading | Every synced title parsed and rewrote the whole device journal. | Merge once per refresh. With 101 entries the test observed one write. Preserve newer local edits, chapter marks and pending writes. Fall back to individual saves on storage failure. |
| Library rendering | Coverage, resume, watch counts and folder ranking repeated scans per card. | Share per-view lookup maps. In a 200-show fixture with 7,000 watched episodes the progress index visits the watched keys twice for the entire view. |

## Scope and decisions

The initial inventory covered 317 tracked files. A TypeScript syntax-tree pass inspected 218 JavaScript and TypeScript sources, including tests, for loops, timers, event listeners, network and database calls, collections and React effects. The rest included declarations, assets, styles, manifests, documentation and deployment files. Review focused on runtime paths and measured database and service activity. Static coverage cannot establish the behavior of every combination of upstream providers, accounts, devices and network failures.

| Scope | Checks and remaining tradeoffs |
| --- | --- |
| Catalog, recommendations and releases | Reviewed metadata lifetimes, snapshots, request sharing, mappings, IMDb refreshes, schedule pagination, provider fallback, release reconciliation and notification handling. Keep the 15-minute release poll, including checks that can reopen completed shows. Expired cache data may remain on disk longer during quiet periods. |
| Proxies and media | Checked image, comic, archive and anime streaming, size ceilings, ranges, disconnects, grant validation, concurrency and budget accounting. Preserve streaming, rate limits and provider-specific retries. No third-party stream load test. |
| Browser, shared code and reader | Reviewed route loading, player controls, watch parties, remotes, timers, progress, subtitles, offline storage, service worker, asset caching and compression. The large HLS dependency is loaded dynamically and absent from the initial HTML and offline precache. Keep full playback support. |
| Sessions and realtime | Reviewed expiry, password work limits, room and connection caps, reconnect windows, cleanup and sign-out. No reduction in authentication cost, privacy safeguards or realtime keepalives. |
| Deployment and backups | Checked container targets, CI, health probes, monitoring schedule, service placement, private traffic, replicas, volume headroom, database health, backup cadence and object inventory. Keep private services private. Retain the scheduled logical backups and the existing database configuration. Backup inventory and manifest checks cannot prove a full restore. |

## Database rollout

The API creates an additive `library_usage` table and triggers in PostgreSQL and SQLite. Initial installation counts existing rows once with writes serialized. The PostgreSQL migration runs under the existing schema advisory lock. Backfill briefly locks library writes. The application treats account, kind and key as immutable identifiers. Maintenance code should use delete and insert when re-keying a row. A bulk restore that disables triggers must restore the matching totals or reconcile them before serving writes.

Deploy the API first and verify health, account sync and the migration before switching the web image. Older clients still get a complete import response. A rollback to the preceding application images can leave the additive counters and triggers in place.

To check totals without returning library content, run this read-only comparison on PostgreSQL. Expect zero mismatches.

```sql
WITH actual AS (
  SELECT account_id, COUNT(*) AS total, SUM(octet_length(value)) AS bytes
  FROM library WHERE kind <> 'notifications' GROUP BY account_id
)
SELECT COUNT(*) AS mismatches
FROM actual a FULL JOIN library_usage u USING (account_id)
WHERE COALESCE(a.total, 0) <> COALESCE(u.total, 0)
   OR COALESCE(a.bytes, 0) <> COALESCE(u.bytes, 0);
```

## Reproduction

Run `npm run lint`, `npm run typecheck`, `npm test`, `npm run test:anime`, `npm run test:e2e` and `npm audit --omit=dev --audit-level=high`. The browser tests need Chromium. PostgreSQL-specific tests use a disposable database through `AFTERFRAME_TEST_POSTGRES_URL`. Keep test fixtures isolated from production. Compare differences in cumulative query calls, temporary blocks and traffic over equivalent intervals. Peak RAM, retained heap and temporary disk writes are different measures.
