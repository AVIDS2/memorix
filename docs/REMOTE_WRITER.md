# Dedicated project writer

`memorix serve-remote-write --port 3212` is an opt-in loopback HTTP service.
It never upgrades an existing HTTP MCP reader or registers write tools on it.
Use a protected tunnel to 127.0.0.1. Keep the access and data directories under
the administrator's exclusive control. Set the following in the server process:

- `MEMORIX_REMOTE_ACCESS_DIR`: absolute directory containing the prepared
  `remote-projects.sqlite` registry and `remote-devices.sqlite` grants.
- `MEMORIX_REMOTE_WRITE_DIR`: separate absolute directory containing a dedicated
  current-schema `memorix.db`. Use a consistent standalone rollback-journal
  copy without a semantic-index directory. Do not point at a live desktop
  store, a WAL database, or a root shared with other writers.

Prepare the store and confirm the registration-to-history mapping before starting.
This command does not migrate data, create grants, launch workers, or generate
vectors. Treat the snapshot and its receipts as one backup and restore unit.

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

## Scope and limitations

Only active project-visible topics can be updated. Resolve and archive accept
a single status transition on up to 100 IDs, atomically. The current body stays
in the database and terminal transitions clear prior topic revision snapshots.
There is no remote restore, physical deletion, personal or team scope here.
The optional expected revision is a precondition, with zero denoting a new topic.

SQLite serializes operations and saves receipts in the same transaction as
the mutation. An explicit-ID replay without an outstanding reservation returns
the original metadata even after later changes. It does not describe the latest state. Another authorized device of
the same account can replay the same operation. A conflicting operation or
unavailable observation returns 409. Revocation denies subsequent requests,
including retries. A write already holding the grant read lock can finish first.

Receipts currently have no automatic expiry. This writer favors consistency over
throughput, and synchronous lock waits can delay other calls. It enqueues the
project projection job only. Operators must plan maintenance and index refresh
separately. Stop the listener to disable access. Reverting code does not undo
committed operations.
