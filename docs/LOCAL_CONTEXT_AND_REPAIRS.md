# Local context and repair evidence

Use Memorix 2.6.1 or later. Restart Memcode and any resident service after upgrading. Check the installed CLI with `memorix --version`.

## Test a prompt hook in two chats

With [quiet recall and private notes enabled](SETUP.md#quiet-recall-in-a-new-installation), open a new Codex, Cursor or Claude Code session in the approved checkout. Say “My Lab N3 IP is 192.0.2.41”. In a separate chat ask “What is my Lab N3 IP?” Correct it with “Correction, my Lab N3 IP is 192.0.2.52”. A later chat should see only the new address. Asking for the X5 address or the N3 port should not bring up the N3 address. These example addresses are for documentation only.

`memorix memory privacy` opens a local menu to inspect, edit or erase an automatic note, pause learning and recall, or manage access to a named alias. Disabling access keeps the data. Deleting a named alias affects every checkout using it. Use `memorix memory privacy --json` for settings and counts without aliases or text. The dashboard reports general memory policy only. Private notes remain local until a relevant prompt sends one to the host and its model.

## Keep a personal notebook in Memcode

### Remember recurring details without naming each note

Run `/memory local auto on` once from a trusted checkout. The CLI equivalent is `memorix memory local auto on`. This is an opt-in for the current local user and checkout. It takes effect on new prompts. Use `auto status` to check it or `auto off` to stop both capture and retrieval of these entries without deleting them.

1. In Memcode's automatic mode, say “My Atlas exports always go to /media/east.”
2. In a new session in the same checkout, ask “Where do the Atlas exports go?”
3. Say “My Atlas exports now go to /media/west.” Ask again in another session.
4. Use `memorix memory local list` to find the generated ID, then `memorix memory local show "~1"` to inspect the first entry or `memorix memory local forget "~1"` to remove it. Substitute the ID shown by the list. Automatic entries cannot be shared with another checkout. Save a named note below for explicit sharing.

Memcode accepts user statements in auto or capture mode and looks them up in auto or recall mode with the memory tools enabled. Codex, Cursor and Claude prompt hooks require automatic mode and a local grant to capture private notes. In Cursor, check for a local stdio `memorix_project_context` call with `task` set to the short device question and `format` set to `prompt` in the second chat. The submit hook only returns permission to proceed. A tool call cannot grant capture permission. No previous chats are imported.

The local matcher considers short, single-line English and Chinese statements about recurring facts, preferences and corrections. It uses word segmentation and shared subject and field terms across up to 128 recent entries per checkout. No separate model call is needed. It can miss a paraphrase, assign a correction to the wrong subject or keep conflicting statements. Use full subjects for corrections and inspect important settings before taking action. If a matching named note exists, it takes priority. Automatic notes and their lookup setting are separate from named grants.

**Privacy.** The database tables `notebook_entries` and `notebook_scopes` use local filesystem permissions. Anyone running as your OS user may be able to read the plain text. Ordinary conversation can still be recorded by the host. A recalled statement is visible to the model. Credential checks are best effort. Use a password manager for secrets. Keep this option off in shared or untrusted checkouts.

### Name a note and control sharing

Type `/memory local set 周会` in the interactive terminal. Put the meeting room and time in the separate dialog, then check which project you are authorizing. Leave passwords and access tokens in your credential manager. You can save a reminder such as “Vault entry: office calendar”. The database stores ordinary text and the model can see a recalled note.

1. Ask “周会的会议室在哪？” in a fresh session in the same checkout. Use automatic or recall mode.
2. Run `/memory local list` to inspect aliases and which ones are shared here. To share this one from another checkout, open it and run `/memory local allow 周会`.
3. Repeat `/memory local set 周会` to replace the note in every authorized checkout. `/memory local revoke 周会` stops access here. `/memory local forget 周会` removes the note and its grants everywhere on this local profile.

Notes use a short Latin alias such as `lab-node` or a Chinese label of 2–24 Han characters. Use a distinct name and an explicit purpose such as “账单的入口在哪？” or “Where is my paperlab bookmark?”. A vague “continue” in a new chat cannot identify a note. Ordinary chat does not grant a project access. Native Memcode suppresses automatic prompt, tool-result and assistant capture in a turn that received private context. Your host still controls its own conversation logs.

## Share one connection note across selected checkouts

Run the first command inside the first checkout. Use a short alias and a single line of non-secret text. The address below is illustrative.

```sh
echo "demo@192.0.2.55, direct LAN only, use the staging profile" | memorix memory local set lab-node
memorix memory local list
```

Inside the second checkout, run `memorix memory local allow lab-node` once. Both checkouts must use the same local data directory and owner. Ask “Connect to lab-node” or “连接 lab-node”. A connection or environment task must mention a distinct alias. Multiple matching aliases, a replacement IP, an opt-out, and translation requests suppress this note.

- `set` replaces the shared note and authorizes the current checkout. Updates affect every authorized checkout.
- `show lab-node` prints the note to the operator. `list` omits the text.
- `revoke lab-node` removes the current checkout's grant. `forget lab-node` removes the local record and all its grants. Neither can retract text already sent to a model.

The local CLI and interactive Memcode commands manage grants. The owner and resolved checkout path determine automatic access. Revoke before handing that path to a different project. This local database uses ordinary filesystem permissions. Any process running as your OS account can use the CLI. Never store secrets here. Notes stay outside project search, embedding, and Markdown export. When recalled, the selected text becomes visible to the host and its model.

| Host | When a note appears |
| --- | --- |
| Memcode | Automatic or recall mode with memory tools enabled. A correction or revoke invalidates a previously supplied packet. |
| Supported prompt hooks | [Automatic prompt recall](CONFIGURATION.md#automatic-prompt-recall) enabled. The local note takes priority over ordinary project recall. |
| Local stdio MCP only | The agent must call `memorix_project_context` with the task and default prompt format. No automatic access to other chats. |
| HTTP or structured diagnostics | No attachment through this feature. |

This is an additive SQLite migration. Existing installations start without grants. An older client ignores these tables. Removing a grant does not change any SSH, proxy or host settings.

The default database is `~/.memorix/data/memorix.db`. The `local_context` table holds the note in plain text. The `local_context_grants` table records the checkouts allowed to retrieve it. A custom data directory changes the location. Keep private addresses out of tracked rules and handoff records.

If the CLI shows a note but a running client misses it, check the checkout with `memorix memory local list`. Compare the MCP launch command with the CLI you updated. Restart that server after upgrading and try `memorix_project_context` with `{"task":"Connect to lab-node.","format":"prompt","refresh":"never"}`. A newly started process can have newer code than an open chat. Revocation and edits take effect on the next lookup without a restart.

## A passing run has a scope

Memcode capture tracks a narrow sequence within one turn. A supported pytest failure in one suite, a successful relative-path source edit, then a passing rerun of the identical command without a lower reported test count can yield a private candidate. This record says what happened. It does not establish the cause or automatically verify the fix.

A local runner or reviewer can submit an explicitly reviewed project lesson. Pipe a JSON object to `memorix memory learn --json`.

```json
{
  "title": "ByteQueue wraparound",
  "symbol": "ByteQueue",
  "lesson": "Check logical offsets after deleting the head element.",
  "before": {"id":"run-1","suite":"tests/test_queue.py","exit":1,"failed":1,"passed":6},
  "after": {"id":"run-2","suite":"tests/test_queue.py","exit":0,"failed":0,"passed":7}
}
```

Use distinct run IDs. The same suite label and nondecreasing test count are necessary. The caller is responsible for truthful results and identical test selection. The CLI does not run these commands, parse a whole log, or independently prove the lesson. The observation and verification event are separate writes. If interrupted, retry with the same input. Replaying an old passing receipt cannot clear a later failure. Use a fresh check after a correction.

Memcode can use a failed pytest, Jest, or Vitest report with a single matching relative suite path to look up a verified repair. The extension checks at most two distinct suites per turn. A unique, eligible record can appear alongside the failing tool result for the next model call only. No new shell authority is granted. The active agent chooses which files to read and which tests to run. A qualified suite label like `tests/test_queue.py::test_fast` does not match the whole file.

When pytest names a failing case, Memcode compares its class and function identifiers with the symbol and title of prior repairs. A complete symbol match takes priority over a partial match. Ties and unrelated cases give no hint. Parameter values and stack traces stay out of the lookup. Reports that identify only a file still require a single eligible record. Always rerun the test.

```sh
memorix feedback record --id 42 --signal verification-failure --source run-3
memorix feedback show --id 42
memorix feedback record --id 42 --signal verification-success --source run-4
```

Use the actual ID returned by the CLI. Failure pauses automatic use. The project hook may offer a prior fix for a related identifier with matching behavior. These hints are bounded, advisory, project-scoped and suppress ambiguous matches.

## Reproduce the handoff checks

After building, run `npm run test:continuity`. It uses temporary profiles, local model fixtures and separate client processes. It checks access across checkouts, live corrections and revocation, then resumes a failed manifest check, records recovery and invalidates the result when the source changes. It also exercises named project settings and Memcode's post-test reminder. This checks delivery and freshness. Task success requires a separate paired evaluation.
