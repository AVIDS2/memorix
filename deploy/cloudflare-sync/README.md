# Self-hosted Cloudflare Workers + D1 relay

This optional provider uses one Worker, one D1 database, and no R2, KV, or
external database. It relays native Memorix sync batches, not SQLite files or
legacy Worker payloads. Start with a fresh database; do not run this alongside
an older relay against the same local data. Use one deployment/database per
namespace. All participating devices must use matching scope and namespace.

## Setup

1. Set `MEMORIX_SYNC_PROVIDER=cloudflare`, `MEMORIX_SYNC_CLOUDFLARE_URL` and
   `MEMORIX_SYNC_CLOUDFLARE_TOKEN` on clients (use a placeholder origin/token
   until your Worker is deployed). Run `memorix sync store status --json`
   with the intended scope to get the namespace. User scope also requires
   `MEMORIX_SYNC_USER_NAMESPACE`. Status does not upload events.
2. Copy `wrangler.example.toml` to `wrangler.toml`, set `SYNC_NAMESPACE`, and
   use Wrangler to create a dedicated D1 database. Fill in its database ID.
3. In this directory run `wrangler d1 execute memorix-sync --remote --file=schema.sql`.
   Set `SYNC_TOKEN` with `wrangler secret put SYNC_TOKEN`; use a unique random
   token of at least 32 characters. Optionally set a different `SYNC_READ_TOKEN`
   for pull-only devices. Do not put either secret in the TOML or commit it.
4. Run `wrangler deploy`; set the actual HTTPS Worker origin and appropriate
   token on each client. To ensure a read-only replica never uploads, use
   `memorix sync store pull --pull-only` with the read-only token.

The relay serves one namespace, requires authentication, and stores events
as plaintext in your Cloudflare D1 database. Anyone with account/database
access may see the replicated project records. Use a private Cloudflare account
and do not use this as a boundary for secrets inside otherwise eligible notes.

## Staying within included usage

The [Workers Paid plan](https://developers.cloudflare.com/workers/platform/pricing/)
starts at USD 5/month per account; it is **not** unlimited flat-rate usage.
The example allows at most 1,000 authenticated requests per UTC day and
20,000 per UTC calendar month that proceed to relay data operations. Lower
these limits with `SYNC_DAILY_REQUESTS` and `SYNC_MONTHLY_REQUESTS`.
The relay also caps storage at 4,096 event batches and 128 MiB of encoded
payload, limits response size with pagination, and rejects over-budget writes
without evicting history. When full, use the existing explicit compaction
workflow with cutoffs known to have been applied by every replica. Do not
compact just to clear a quota if a device still needs the deleted events.

These safeguards are per deployment and **not** an account billing cap.
Incoming requests can still count even if they are denied or throttled;
Cloudflare also counts other workloads on the same account. D1 has separate
[included quotas](https://developers.cloudflare.com/d1/platform/pricing/).
Use a low sync frequency, avoid immediate retry loops, monitor Worker and D1
usage, and configure [Cloudflare spending controls](https://developers.cloudflare.com/workers/platform/spend-management/)
where available. Cloudflare's Workers spending limit does not cover D1 and is
not an exact maximum bill. Users who require a strict no-overage policy should
evaluate Workers Free's enforced quotas (including its lower Worker CPU limit)
or use the filesystem provider; the Paid plan cannot guarantee a $5 invoice.

## Acknowledged cleanup

Set `MEMORIX_SYNC_CLEANUP` on the clients to remove events that every device has
applied. See [the configuration guide](../../docs/CONFIGURATION.md#acknowledged-relay-cleanup).
Acknowledgements travel with the normal pull and need no extra request. An
automatic cleanup needs up to two requests every six hours per `auto` device.

To upgrade an existing relay, run `schema.sql` again, deploy the new Worker, and
only then set `MEMORIX_SYNC_CLEANUP` on the clients. The schema only adds two
tables and keeps stored events. Without them the new Worker still serves push,
pull and `compact --through`, and older clients keep working; cleanup requests
get HTTP 501. A client that already has the variable set stops with a message
until both steps are done. Once a cleanup has run, do not go back to an older
Worker: it cannot tell a new device that history is missing.

A full relay keeps answering pulls, so devices can still acknowledge and make
room. The read-only token can acknowledge for its own pull-only device, but it
cannot list or retire devices or delete anything.

## Local test

The integration test needs Miniflare 4 with a Workers runtime supporting the
configured compatibility date. From this directory, run
`node smoke.mjs /path/to/node_modules/miniflare`. Pass a bundled ES module of
`src/sync/adapters/cloudflare.ts` as the second argument to also exercise
the actual client over HTTP with 34,000 synthetic observations. The test uses
an ephemeral D1 database. No account, deployment, or live credentials are
needed.
