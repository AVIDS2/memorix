# Using personal preferences from the CLI

The client is opt-in. It needs the separate personal MCP service (#566),
registry (#551) and device enrollment (#552). A project grant by itself
cannot read or change personal preferences. Local commands work as before
when no remote environment is configured.

In a dedicated client environment, set `MEMORIX_REMOTE_PERSONAL_URL` to a
protected loopback HTTP origin such as `http://127.0.0.1:3213`. Supply
`MEMORIX_REMOTE_DEVICE_TOKEN` from a secret manager. Do not put secrets in
command arguments. Never expose the listener to a public network. Keep
client variables out of the server environment.

## Check the binding

Choose a checkout with one trusted Git origin. SSH and HTTPS forms resolve
to a canonical HTTPS origin. The server resolves its registered historical
project ID. It also resolves the personal owner from the device grant.

```sh
memorix memory long-term capabilities --cwd ./books --json
memorix memory long-term list --cwd ./books --json
```

Check the project, personal read/write and context capabilities. A partial
configuration, an unsupported action, a retired credential or an invalid
receipt fails closed. The client does not use a local database as fallback.
Remote project searches and observation writes require their respective
adapters (#557, #562) and URLs. This change only supplies personal commands.

## Add a rule and check a fresh task

```sh
memorix memory long-term add --scope user --portability portable --kind semantic --title "Release notebook" --text "Use blue ink." --applicability "Only when no color is specified" --cwd ./books --json
memorix context "Release notebook" --brief-json --refresh never --cwd ./another
```

Use another checkout and another authorized device to check portability.
Omit `--portability` to keep a user record project-bound. The optional
`--agent` task label does not grant access. Actor overrides are rejected.
Only manual user records are in scope. New proposals can remain candidates.
Review before using `qualify` or `approve` with `--id` and `--reason`.

The remote context is personal only. It contains no local project snapshot,
code graph, project history or session handoff. It is built on request.
For a new Agent session, run the context command with the complete task and
supply the returned brief as context. The CLI does not install a hook or
guarantee that an Agent will request, read or follow the brief.

Check `receipt.selected` and `receipt.retrieval.durable` separately from the
brief text. A long instruction may be a reference only. Use
`memory long-term show --id durable:<id>` to read the full active rule.
An ordinary ID can inspect an accessible historical version. List defaults
to 50 records, accepts a limit up to 100 and supports `--all` for history.

## Replace, retire and retry

Use `memory long-term replace` with the current memory ID, a reason and all
new fields, retaining scope and portability. Use `archive` with the ID and
a reason to retire a rule. Use `supersede` with `--superseded-by` to link
another eligible record. These actions require personal write access.

If a response is lost, repeat the identical command with the same person
and a compatible project. No operation ID needs to be recorded. The service
can replay an existing receipt across devices. A stale request after the
state changed can conflict. Inspect the current version before proceeding.
To deliberately re-add the same rule after archiving it, supply
`--after-archive` with its archived memory ID and the same document fields.
This is a memory reference, not a retry token. Never use it to recover a
lost acknowledgement.

Unset remote variables only when deliberately returning to local mode.
There is no implicit copying between local and remote data.
