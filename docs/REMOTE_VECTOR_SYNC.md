# Incremental vectors for a dedicated remote store

This operator command is off by default. It tracks changes in one prepared
SQLite database and publishes only changed project documents to a local LanceDB
table. It does not start a network service or a background scheduler. Run it
on the store host. The read and write processes must implement the same
`remote_vector_sync` protocol. Never use a desktop database or mix with an
older reader, an independent backfill worker or another index maintenance job.

## Prepare a disposable copy

Stop clients first. Back up the entire data directory including the database,
queue and derived tables as one consistent snapshot. Use a trusted standalone,
current-schema rollback-journal `memorix.db`. Keep it under administrator control.
The writer and worker use `MEMORIX_REMOTE_WRITE_DIR`. The separate reader uses
`MEMORIX_REMOTE_DATA_DIR` pointing at that same directory. Keep credentials
and the access registry separate.

Set `MEMORIX_REMOTE_VECTOR_SYNC=1` in the worker and compatible servers.
Set `MEMORIX_REMOTE_EMBED_MODEL` and `MEMORIX_REMOTE_EMBED_DIMENSIONS` on
the worker and reader. Use the exact original model identifier, pipeline and
dimensions. For a **new** store without a semantic index, run:

```sh
memorix repair remote-vectors --initialize --json
```

For an **existing** snapshot, only after verifying provenance and consistency:

```sh
memorix repair remote-vectors --initialize --adopt-existing --json
```

Adoption requires a matching table. Its presence cannot prove row-by-row
freshness. Previous table names normalize slashes in model names, so different
models can share a name. The flag is an operator attestation. Do not adopt
unverified data. Initialization records the raw model and dimensions and
imports prior SQLite vector-edit markers. It neither scans for missing history
nor embeds existing rows. Use one model per dedicated store. Repeating setup
cannot switch models.

## Bounded publication

Start both compatible services after initialization. Set
`MEMORIX_REMOTE_EMBED_URL` to a trusted loopback endpoint of the form
`http://127.0.0.1:PORT/v1/embeddings` on the worker and reader. The endpoint
receives document text on the worker and query text on the reader. Check its
privacy and billing policy. The remote settings are explicit and independent
of local model discovery. Keep budgets small.

```sh
memorix repair remote-vectors --project-id example/books --max-changes 10 --json
memorix repair remote-vectors --project-id example/books --max-changes 10 --watch-seconds 60 --json
```

The operator selects an already-authorized project ID. This command is for
trusted administrators with direct file access. It has no client-grant API.
Each invocation processes at most 1–100 changes in that project. Each change
can issue at most one document request. A removal or a staged response costs
none. Optional watching polls every 200 ms and waits for up to 1–600 seconds.
An in-flight operation can finish later. A supervisor must explicitly start
another bounded invocation when the process exits. Without a worker, keyword
reads remain current and dirty vectors stay excluded by a compatible reader.

The result reports publications, removals, superseded work, requests, total
pending rows and uncertain rows. Review nonzero counts and command failures.
No new ANN build, compaction, whole-store repair or missing-vector backfill
is requested. This does not prevent Lance from doing internal I/O.

## Failure handling

Observation triggers coalesce work by project and observation in the write
transaction. A new token invalidates superseded work. A publisher lock
serializes workers, without holding a SQLite transaction across network or
Lance operations. A compatible reader excludes pending rows and checks the
generation again before returning results. Keyword reads are independent.
The SQLite and Lance files do not form one atomic transaction.

- `pending` is eligible for processing. Terminal, missing or non-project
  observations remove the corresponding vector without sending text.
- `ready` contains a validated vector in SQLite. A retry after a publication
  failure reuses it and can safely repeat the Lance upsert.
- `sending` can mean a request was billed even though no response was saved.
  The worker will not automatically send it again. Inspect the provider and
  query the local queue for the affected observation and phase, without
  exporting its vector. A retry can incur another charge. After reconciling
  the uncertainty, explicitly retry only that ID and its current content:

```sh
memorix repair remote-vectors --project-id example/books --max-changes 1 --retry-id 42 --json
```

The command tracks database mutations. Passage of time alone does not enqueue
a future-dated or expired observation. The reader still enforces visibility
and time validity against SQLite. A superseded network call may have cost one
request. Never infer exactly-once external billing from a database transaction.

To stop, disable the operator job and stop the paired services. Keep all queue
state. Do not drop triggers, clear the marker, or downgrade a reader on a
managed store. Restore an entire consistent copy only after reconciling changes
and any outstanding requests.
