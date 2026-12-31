# Dedicated project writer

`memorix serve-remote-write --port 3212` is an opt-in loopback HTTP service.
It never upgrades an existing HTTP MCP reader or registers write tools on it.
Use a protected tunnel to 127.0.0.1. Keep the access and data directories under
the administrator's exclusive control. Set the following in the server process:

- `MEMORIX_REMOTE_ACCESS_DIR`: absolute directory containing the prepared
  `remote-projects.sqlite` registry and `remote-devices.sqlite` grants.
- `MEMORIX_REMOTE_WRITE_DIR`: separate absolute directory containing a dedicated
  current-schema `memorix.db`. Use a consistent standalone rollback-journal
  copy without a semantic-index directory by default. Do not point at a live desktop
  store, a WAL database, or a root shared with other writers.

Prepare the store and confirm the registration-to-history mapping before starting.
This command does not migrate data, create grants, launch workers, or generate
vectors. Treat the snapshot and its receipts as one backup and restore unit.

## Optional vector synchronization

Set `MEMORIX_REMOTE_VECTOR_SYNC=1` only for a dedicated database prepared by
an administrator for vector synchronization. Without this setting the writer
rejects both a semantic-index directory and a database with a
`remote_vector_sync` table. With it, startup and each write request verify the
sync metadata row (singleton 1, nonempty model, positive dimensions and
nonnegative generation), the `remote_vector_dirty` columns, and the three
observation triggers `remote_vector_insert`, `remote_vector_update` and
`remote_vector_delete`. The writer refuses writes if validation fails.

The administrator must provision and verify the schema and trigger behavior
before enabling this mode. Only the administrator may change the schema.
The writer does not run embeddings or maintain the semantic index. Run the
separately configured synchronization worker and monitor its dirty queue
and failures. Back up the synchronization metadata and dirty records with
the database. Do not enable this mode on an unprepared store.

## Request contract

1. Verify `GET /health` reports `mode: remote-write`. The trusted tunnel must
   authenticate the endpoint. The mode probe alone cannot do that.
2. POST an empty JSON object to `/v1/bind` with a device bearer credential and
   `Mcp-Project-Origin` set to a canonical HTTPS Git origin. The server derives
   the account and project from a matching write grant and registration.
3. POST `{binding, operation}` to `/v1/operations` with those same headers.
   Echo the exact binding. Use one UUID per logical operation and keep the same
   UUID and validated payload after an uncertain response. See
   [the strict request and receipt schemas](../src/remote/write-contract.ts).

## Server-managed retries

Existing explicit-ID clients can keep using `/v1/operations`. New clients check
for `recovery: server-v1` in health and bind as above. Every POST repeats the
credential and canonical origin. Never mix protocols to resume a request.

1. POST the same envelope to `/v1/prepare`. The server ignores the provisional
   UUID for matching and returns `{binding, operationId}`. It records the intent
   digest, target state fingerprint and authorized device in the same project
   database. No observation text is queued.
2. Replace the provisional UUID with that ID and POST to `/v1/commit`.
   A competing edit to those targets returns 409. Unrelated topics can proceed.
   A successful transaction persists the new fingerprint alongside the receipt.
3. After delivering the verified receipt, POST `{binding, operationId}` to
   `/v1/ack`. This releases only this device's reservation for this operation.
   The receipt remains. A late acknowledgement cannot release a newer reservation.

A fresh process or another authorized device can repeat the same normalized
request from step 1. The account and project must still match. If another
device acknowledges its replay, the original device can still recover. Pending
entries, including abandoned requests, have no automatic expiry. They can
block identical commands after intervening edits. Inspect current state and
pin the current revision to request a deliberate change. Do not purge pending
entries on a timer. Back them up with the store and restrict access to hashes.

Once all participants acknowledge, the same command is a new intent. Equal
content or an already-completed transition produces no change to history or
generation. A separate receipt can still be recorded. Before the first prepare
arrives, the server cannot recognize an old command. Use revision preconditions
to protect against that interval.

## Retiring abandoned operations

Retention is opt-in. Run the following as an operator with the same private
directories as the writer. No HTTP maintenance route is exposed. The command
exits without listening. The cutoff applies to the entire configured store.
Choose a UTC instant older than the recovery window promised to devices.

```sh
memorix serve-remote-write --retire-before 2026-01-01T00:00:00Z
memorix serve-remote-write --retire-before 2026-01-01T00:00:00Z --apply-retirement
```

The first command reads a snapshot. The second recomputes candidates in a
write transaction. Back up the complete database first. Each run handles up
to 100 rows, pending participants first. Repeat with the same cutoff until
both counts are zero. The initial apply builds a historical receipt index.
Schedule that step during low traffic. A batch limit bounds deleted rows,
not the time needed to scan pinned history or build indexes.

- Prepare and commit refresh only the participating device. Old undated
  reservations start aging on upgrade. Revocation blocks access immediately.
  An offline or revoked device's reservation ages under the same policy.
- A receipt is eligible only if its commit precedes the cutoff and no device
  references it at the start of the batch. A shared participant can still
  confirm its receipt. An uncommitted ID is fenced when its last holder leaves.
- Retiring a receipt retains its scoped ID. Retiring an unresolved participant
  also retains the scoped intent digest. These compact keys prevent a delayed
  command from silently starting over after its last reservation is gone.
  Once all devices acknowledged normally, only the ID is retired. A fresh
  operation may intentionally repeat the content.
- A retired request returns HTTP 410. Review the target before deliberately
  changing the revision precondition. Do not discard the keys, automatically
  retry with new IDs, or mix an older writer binary into an upgraded store.

This reduces live ledger data. The permanent keys still grow, and SQLite
can reuse free pages without shrinking the file. No automatic vacuum runs.
Restore data, receipts, pending rows and retirement keys as one unit. Restoring
an older snapshot can lose newer protections. Reconcile it before serving.

## Scope and limitations

Only active project-visible topics can be updated. Resolve and archive accept
a single status transition on up to 100 IDs, atomically. The current body stays
in the database and terminal transitions clear prior topic revision snapshots.
There is no remote restore, physical deletion, personal or team scope here.
The optional expected revision is a precondition, with zero denoting a new topic.

SQLite serializes operations and saves receipts in the same transaction as
the mutation. An unretired explicit-ID replay without a reservation returns
the original metadata even after later changes. It does not describe the latest state. Another authorized device of
the same account can replay the same operation. A conflicting operation or
unavailable observation returns 409. Revocation denies subsequent requests,
including retries. A write already holding the grant read lock can finish first.

Receipts currently have no automatic expiry. This writer favors consistency over
throughput, and synchronous lock waits can delay other calls. It enqueues the
project projection job. In vector-sync mode the administrator-provided
triggers record vector changes for separate processing. Operators must plan
maintenance and index refresh separately. Stop the listener to disable access. Reverting code does not undo
committed operations.
