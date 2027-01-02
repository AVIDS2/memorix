# Remote project writes from the CLI

Use a binary containing this change. **Older CLI builds can silently ignore these
variables and write locally.** Check the installed version before using this mode.
The dedicated server must implement the project write contract. A read-only MCP
endpoint cannot accept writes.

In a dedicated client environment, set `MEMORIX_REMOTE_WRITE_URL` to the loopback
origin of an authenticated tunnel (for example `http://127.0.0.1:3212`). Supply
`MEMORIX_REMOTE_DEVICE_TOKEN` from a secret manager, with an independent write
grant per device. Do not store credentials in the repository or pass them on the
command line. The mode probe cannot authenticate the tunnel peer.

```sh
memorix memory store --topic-key notes/retry --title "Retry policy" --text "Use a single retry" --cwd ./checkout --json
memorix memory store --topic-key notes/retry --title "Retry policy" --text "Updated policy" --expected-revision 1 --cwd ./checkout --json
memorix memory resolve --id 42 --json
memorix memory archive --ids 42,43 --json
```

Use the IDs from the actual receipt. Topic keys are stable edit targets. Supply
an explicit key when changing the title or when the suggested key is unsuitable.
Use `--expected-revision 0` for create-only. Without a precondition concurrent
updates can overwrite each other. Only project-visible records are supported.
Resolve and archive retain the current body and clear prior topic snapshots.

## Recovery without a client journal

Upgrade the dedicated writer first. It must advertise `recovery: server-v1`.
The CLI refuses older writers before sending credentials. If upgrading from
the experimental journal build, finish outstanding commands using that build.
This CLI only inspects a pre-existing journal in read-only mode and refuses a
matching pending entry. It never creates or removes a journal.

Repeat the exact command after an uncertain commit. A different checkout or
authorized device can recover it using the same account, canonical origin and
project. No operation ID or Agent identity is needed. The server matches the
normalized request, including expected revision, fields and ID order. Changing
those values can start a different operation. The original text is never queued
for background delivery. A lost commit response or 5xx gets one immediate retry.

The CLI prints the verified receipt before acknowledging it. If acknowledgement
fails, keep the successful result. Each participating device acknowledges its
own reservation. An abandoned reservation may remain on the server. If a
target changed while the operation was pending, inspect the current state
before choosing a fresh `--expected-revision`. Do not retry blindly on conflict.

The server has no default expiry. An administrator may explicitly select a UTC
cutoff to retire pending intents. A 410 from prepare or commit means the intent
is retired. Stop and inspect the current target before deliberately starting a
new operation with its current `--expected-revision`. The CLI never adds a
revision automatically. A 410 from acknowledgement does not undo a verified
receipt or trigger another write; keep the receipt and note the warning.

If the server is offline or the device has been revoked, stop and verify access
and the target state when access is restored. Repeated commands cannot resolve a
retired intent or restore access. The CLI does not fall back to local writes.

After acknowledgement a repeat can get a new receipt. Unchanged content and
completed transitions do not increment revisions. For intentional A to B to A
edits, acknowledge each change. A server cannot identify intent before it
receives the prepare request or after all participants acknowledge it. Use an
explicit revision for concurrent edits. Receipt metadata describes the commit,
which may differ from the latest observation.

Unsupported remote commands fail instead of entering local storage. A build with
the remote reader can additionally use `MEMORIX_REMOTE_URL` for reads. To
return to local operation deliberately, unset all remote client variables.
This feature does not queue the original text, send it in the background or
install an agent hook.
