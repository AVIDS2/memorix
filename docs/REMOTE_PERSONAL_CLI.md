# Using personal preferences from the CLI

The client is opt-in. It needs the [personal MCP service](REMOTE_PERSONAL.md),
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

Remote add and replace accept confirmed statements only. A title, body, fact,
tag or applicability containing an unconfirmed proposal is rejected before
the client contacts the service, and the server also rejects it. Keep a
proposal in the local long-term store and review it locally. Even after local
review, text that still matches the unconfirmed-wording check is not sent;
record the reviewed decision as a clear, confirmed statement instead.

```sh
memorix memory long-term add --scope user --portability portable --kind semantic --title "Release notebook" --text "Use blue ink." --applicability "Only when no color is specified" --cwd ./books --json
memorix context "Release notebook" --brief-json --refresh never --cwd ./another
```

Use another checkout and another authorized device to check portability.
Omit `--portability` to keep a user record project-bound. The optional
`--agent` task label does not grant access. Actor overrides are rejected.
Only manual user records are in scope. Unconfirmed proposals must stay local
for review and cannot be added to the service.

The remote context is personal only. It contains no local project snapshot,
code graph, project history or session handoff. It is built on request.
For a new Agent session, run the context command with the complete task and
supply the returned brief as context. The CLI does not install a hook or
guarantee that an Agent will request, read or follow the brief.

## Sync a locally reviewed record

Project sync keeps original hook captures local, even when a code reference
automatically qualifies one. After review, save the final decision as a
separate explicit project observation. Previously queued qualified hook
captures are withdrawn on retry. This does not erase past relay history.
The following command applies to personal records only.

Use the normal local `memory long-term qualify` or `approve` command first,
with a reason, while the remote profile is unset. Then explicitly opt into
remote personal access and run:

```sh
memorix memory long-term sync-reviewed --id LOCAL_ID --cwd ./books --json
```

`LOCAL_ID` also accepts a `durable:` reference. The command reads the existing local store, checks the current local owner,
the source project, scope, active source evidence and a deliberate review
event, then sends only the approved document fields through the personal add
contract. Automatic qualification alone is insufficient. A manual
qualification or approval event is accepted. The local source is checked
again immediately before sending. The remote device must have personal write
permission; no local data is sent when the review check fails. A local record
with unresolved wording still cannot be sent. No state flag or text supplied
to `sync-reviewed` can substitute for the local record.

The service trusts a device that already has write permission; it cannot
independently attest local human review. Treat access to the local store and
that device credential as trusted. Repeating the command with an unchanged
record uses the existing remote add receipt and does not create a duplicate.
The remote record is a separate manual personal record; local source evidence
and audit history are not uploaded. Project-bound records stay project-bound;
the command must be run from their original checkout.

Check `receipt.selected` and `receipt.retrieval.durable` separately from the
brief text. A long instruction may be a reference only. Use
`memory long-term show --id durable:<id>` to read the full active rule.
An ordinary ID can inspect an accessible historical version. List defaults
to 50 records, accepts a limit up to 100 and supports `--all` for history.

## Review several preferences

Use `memory long-term manage` with the remote personal profile. Ask the
server operator to enable management first. The examples use memory IDs
from the list. There are no operation numbers to remember or copy.

```sh
memorix memory long-term manage list --cwd ./books --limit 100 --json
memorix memory long-term manage list --cwd ./books --after "$cursor"
memorix memory long-term manage revoke --cwd ./books --ids "$a,$b,$c" --except "$c"
memorix memory long-term manage revoke --cwd ./books --ids "$a,$b,$c" --except "$c" --apply
memorix memory long-term manage list --cwd ./books --archived
memorix memory long-term manage erase --cwd ./books --ids "$a" --apply
```

A batch without `--apply` only previews the current selection or reports a
verified prior commit. In a terminal, `--apply` shows the exact targets
again and asks you to type the verb. Any other reply cancels. Use
`archive` for routine retirement or `revoke` to withdraw a rule. Both
preserve history. Erasure is irreversible in the current store and separately
disabled. See the service guide for exclusions.

In a noninteractive workflow, first request a preview with `--json`.
After the operator has reviewed it, pass that entire JSON on standard
input to the same command with `--apply --json`. The client compares it
with a fresh preview. Do not pipe an unreviewed preview directly to apply.
A bare yes, a digest alone or a different selection cannot approve changes.
If the reply is lost, repeat the original preview. Only an intact prior
outcome can be reported as committed. No client file is needed.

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
