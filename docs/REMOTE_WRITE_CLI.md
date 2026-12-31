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

The CLI obtains the binding from the authenticated writer. It reserves a UUID in
a separate per-user SQLite journal before the first write attempt. The journal
under `~/.memorix/remote-write-journal` contains only binding and request hashes
and pending UUIDs. Protect the user profile, including its parent directories and
Windows ACLs. Hashes can still disclose low-entropy inputs through guessing.

A dropped connection or 5xx response gets one immediate retry. If the outcome
is unknown, **repeat the same command from the same user profile**. No operation
ID needs to be copied. Keep the journal until the request is reconciled. Altering
the payload, rebinding the project, switching profiles or deleting the journal
can start a separate operation. Separate devices do not synchronize pending IDs.
An exact receipt or definitive writer conflict releases the pending key. After
confirmation, intentional repeats can get new IDs. A stored receipt describes
the original commit and may differ from the current observation.

Unsupported remote commands fail instead of entering local storage. A build with
the remote reader can additionally use `MEMORIX_REMOTE_URL` for reads. To
return to local operation deliberately, unset all remote client variables.
This feature does not queue the original text, send it in the background or
install an agent hook.
