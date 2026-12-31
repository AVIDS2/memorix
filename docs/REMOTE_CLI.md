# Read a remote project from the CLI

Use a CLI build containing this feature and a trusted, dedicated read-only HTTP MCP endpoint.
Older CLIs can ignore these environment variables and select local data. Do not use an old
binary to check the connection. In a new build, the remote response includes
`project.mode: "read-only"` and the registered project ID.

1. Have the operator register the canonical Git origin with its historical project ID
   and issue one device credential for the account. Keep a separate credential per device.
2. Forward the dedicated service port through an authenticated tunnel. Only a literal
   loopback origin such as `http://127.0.0.1:3211` or `http://[::1]:3211` is accepted.
   The health check verifies the mode, not the identity of the tunnel peer.
3. Set `MEMORIX_REMOTE_URL` to that origin and supply `MEMORIX_REMOTE_DEVICE_TOKEN`
   through your secret manager in the client process environment. Never commit credentials
   to a checkout. No agent identity or project root on the server is required.

```sh
memorix search "release notes" --cwd ./checkout --quality balanced --json
memorix memory search --query "release notes" --limit 5 --quality thorough --json
memorix memory detail --id 42 --json
```

The current directory or `--cwd` must belong to a Git checkout with one supported
SSH or HTTPS `origin`. The server selects the ID. Every response must match the
same origin and binding. Details accept numeric IDs and scoped `obs:42@org/project`
references. Batches contain up to 20 IDs. Search returns `project`, `entries` and
`retrieval`. Detail returns `project` and `documents`. These are reduced project
projections, without local paths or full local metadata.

Search covers active project-visible records only, with a 512-character query and
at most 50 results. If the server advertises ranked search, the CLI sends one search
with the selected quality. Fast selects keywords by default. Balanced and thorough
request hybrid ranking. Use `--retrieval keyword|vector|hybrid` to override this
selection, for example `memorix search "why did we rotate credentials" --quality thorough --retrieval hybrid --json`.
Check `retrieval.backend`, `vectorUsed` and `intent`. Without a matching index,
hybrid can report keyword-only results. Explicit vector mode fails if unavailable.
Only a server explicitly configured with a query provider can embed queries.

An older literal-only endpoint rejects explicit mode selection in this CLI. Without
that flag it retains the following client profiles (backend `remote-literal`).

| Quality | Behavior |
| --- | --- |
| fast | One search, preserving server order. |
| balanced (default) | Fetch up to three times the requested count, capped at 50. Prefer phrase matches in titles. |
| thorough | When the phrase leaves room, append results from up to three distinct whitespace-delimited words of length two or more, deduplicated by ID. |

Setting either variable opts the process into remote-only reads. Missing configuration,
unsupported commands (including context and writes), actor overrides, invalid receipts,
redirects, lost connectivity and revocation fail with a nonzero exit. With `--json`,
errors go to stderr and no partial result is written to stdout. Each HTTP request has
a 15-second timeout. To return to local mode deliberately, unset both variables.
