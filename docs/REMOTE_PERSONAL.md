# Personal long-term memory on a dedicated host

This is an opt-in loopback MCP service. It exposes a person's manual user
memories separately from project observations. It never takes an owner,
account, device, local path or Agent identity from tool arguments.

## Provision a disposable store

Use the account project registry and device grant contracts from #551 and
#552. These are separate changes. This branch consumes their prepared
`remote-projects.sqlite` and `remote-devices.sqlite` files. Keep the registries
in an administrator-only access directory. Every allowed device needs access
to each intended project. A project grant alone conveys no personal rights.

After independently verifying the person and the device assignment, trusted
host code can use the SDK:

```ts
import { grantRemotePersonalAccess, revokeRemotePersonalAccess } from 'memorix/sdk'

const device = { accountId: 'account', deviceId: 'laptop' }
grantRemotePersonalAccess(accessDir, { ...device, personId: 'alice', access: 'write' })
// To remove only personal access later:
revokeRemotePersonalAccess(accessDir, device)
```

Use the same verified person ID for this person on every device. The same
person ID in another account resolves to a different owner. The registry
stores a random, stable owner ID. Revocation preserves the owner and prevents
reassignment to a different person under the same credential. Rotate the
device credential through the device SDK first, then grant access again.
This service does not authenticate a human or claim existing local records.

Use an isolated, trusted, current-schema `memorix.db` with the three long-term
memory tables already present. Use separate absolute directories. All three
SQLite files must use DELETE journal mode. Never change the mode of a live
desktop store. The service refuses the active local profile, but cannot
identify every historical copy. Protect the files and their parent directories.
Take a consistent backup of all three before starting. Do not mix older
writers or independent maintenance jobs with this preview.

## Start and check

Set `MEMORIX_REMOTE_ACCESS_DIR` and `MEMORIX_REMOTE_PERSONAL_DIR` on the host.
Keep client profile variables out of the service environment.

```sh
memorix serve-remote-personal --port 3213
```

Use a protected tunnel to 127.0.0.1. Check `GET /health` for mode
`remote-personal`, version 1. Send stateless HTTP MCP requests to `POST /mcp`
with a device bearer credential and `Mcp-Project-Origin` set to the exact
registered HTTPS origin. Never put credentials in URLs. Browser origins,
local path selectors and session IDs are rejected. See the [manual CLI](REMOTE_PERSONAL_CLI.md).

| Tool | Activation | Actions |
| --- | --- | --- |
| `memorix_personal_read` | Current device, project and personal grant | capabilities, list, show |
| `memorix_personal_context` | Also pass `--enable-context` | context with a complete task |
| `memorix_personal_write` | Also pass `--enable-writes` and grant personal write | add, replace, qualify, approve, archive, supersede |
| `memorix_personal_review` | `--enable-management` and personal read access | ID pages with optional `archived`, `before`, `afterId` and `limit` |
| `memorix_personal_batch` | Management, writes and personal write access | preview or apply explicit withdrawals and archives. Erasure additionally requires `--enable-erasure` |

Verify the MCP result, binding, action
and receipt. HTTP 200 alone does not establish success. List and show can
include candidates. Only eligible records with explicit user evidence and
server enrollment can enter the task brief. Portable records follow the
person across registered projects. Project-bound user records stay with
their source project. This service does not expose team records or
project, team or private observations.

## Review and manage a batch

The server does not activate management, writing or erasure by default. With
management enabled, call `memorix_personal_review` with an empty object to
browse the first page. Follow `next` as `afterId` until absent. The cutoff
is a review filter only. The caller is responsible for selecting records
and preserving exceptions. Pages do not form a frozen snapshot.

For a withdrawal, send `{ action: "preview", mode: "revoke", ids, except }`
to `memorix_personal_batch`. Select 1–1,000 unique memory IDs. Exceptions
must be a subset leaving at least one target. Display the returned items to
the user. After explicit approval the client sends the same selection with
`action: "apply"` and the returned `digest`. Never automatically approve a
replacement preview. The server recomputes the reviewed snapshot under
lock. A successful retry returns `replayed: true` and zero new changes.
Review again on a conflict. The digest is a concurrency check. It does not
prove human consent, so give write access only to trusted clients.

Both revoke and archive retire the records, with distinct event reasons.
Erasure uses `mode: "erase"` without exceptions and requires a separate
review of already archived, unlinked original additions. Missing or
inconsistent receipts, replacement dependencies and an existing migration
ledger for this person block deletion. The operation removes rows,
enrollment, evidence and events from this store. Preserve the content-free
receipts for safe retries. They contain metadata such as hashes and IDs.
This does not erase backups, external copies or text already delivered.

## Retry and recovery

The first authorized mutation installs two ledger tables in the same
transaction as the memory change. Identical validated changes replay across
devices while the recorded state is still current. Portable adds share a
single intent per owner. Project-bound adds also include the project.
Replace targets the previous memory ID. It writes a successor and retires
the old version atomically. Late retries cannot reactivate retired rules.

After an ambiguous result, resend the same request. No client operation ID
or disk journal is needed. A conflict requires inspection. To deliberately
add the same rule again after archival, include the archived memory ID in
`afterArchive` with the matching fields. This creates a new record and keeps
the archived record intact. Retrying the explicit re-add replays its receipt.

Selection is lexical. At most three items are returned. A long instruction
becomes a reference rather than a partial rule. Matching scans the eligible
owner rows, and synchronous SQLite work can delay other requests. No model,
index backfill, timer or ledger pruning is started. Registry read locks cover
each memory transaction. A request already holding the lock may complete
before revocation. Already delivered text cannot be withdrawn.

Stop the listener to disable access. Preserve the registries, memories and
receipt tables together. After a partial restore, stop and reconcile pending
work before retrying. Never reset the owner mapping to recover access.
