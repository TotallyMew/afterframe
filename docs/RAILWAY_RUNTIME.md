# Production runtime and rollback

The public web service proxies the private API. Private web liveness is local. Public `/api/health` still checks the database. Keep one API replica while rooms, pairing and in-flight egress reservations are process-local. Do not put Postgres on a public endpoint.

## Release order

1. Publish through Security & Quality CI on main. Wait for the PostgreSQL 18 restore job and the application tests. Use the resulting commit-specific GHCR tags for web, API and backup. The release checker runs the same image as API.
2. Deploy API first with its built-in release timer enabled. It installs additive release schedule, job and library revision tables. Bump the schema marker in both places in `account-storage.mjs` when the schema changes. The worker deliberately skips migrations.
3. Configure the private release cron with `node apps/api/server.mjs --release-once`, one replica, no restarts and `*/15 * * * *`. Reference API variables for the two private database URLs, TMDB credentials and public origin. Verify a successful run. Use the backup image with `AFTERFRAME_VERIFY_RESTORE=1` to validate the uploaded checksum and restore a disposable, socket-only database before pruning. Keep the 03:00 UTC daily schedule and 14 dumps.
4. Once the worker succeeds, set `AFTERFRAME_EXTERNAL_RELEASES=1` on API. The web service and then API can use Railway serverless. Verify public health, static assets, account sync and `/api/status?monitor=1` after the transition. A verified backup and a release pass should set both job booleans. GitHub checks them at minute 17 every 2 hours. Scheduled Actions can be delayed. Nightly backups exclude regenerable cache table data (`afterframe_metadata`, `afterframe_imdb_dataset`, `afterframe_snapshots`) while preserving table schemas and verified restores.
5. Set `AFTERFRAME_BILLING_ANCHOR` to the UTC start instant of the Railway billing period. Omitting it uses UTC calendar months. Existing calendar totals are retained conservatively in the first overlapping month. Limits cover archive and comic traffic only. In-flight reservations are local and counters are persisted in batches.

## Recovery

If a cold wake fails, disable sleep on the affected service. If release checks stop, clear the external worker flag on API and suspend the cron after confirming the internal timer is active. The shared claim prevents duplicate work during the handover. If needed, revert web first, then API, then backup to the previous verified image tags. Leave additive tables and triggers intact. Older clients use the full account response. A client with a missing or invalid revision requests all sections.

Sensitive backup contents must stay inside the backup service. Check the latest job output, object date, verified digest and restore result. A failed restore or checksum check leaves prior dumps in place. Investigate disk growth at 70% of volume capacity and escalate at 85%. Check the previous 48–72 hours of integrated memory, cold-load latency, playback saves, scheduled job health and public 5xx before attributing cost changes to a release.
