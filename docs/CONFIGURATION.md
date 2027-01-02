# Memorix Configuration Guide

Memorix uses TOML as its main configuration model:

- global defaults: `~/.memorix/config.toml`
- project overrides: `<git-root>/memorix.toml`

The project file is loaded only after Memorix has resolved the real project root
from `.git`. Config files do not decide project identity.

`memorix init --defaults` creates a starter file for the current user. For shared defaults run `memorix init --project --defaults` at the Git root. Existing files stay intact. No model is required to test basic memory. Run `memorix config models` to inspect which source supplied each setting. Use `memorix config migrate --global --models` to preview importing existing model environment variables. Add `--apply` only after checking the preview. Keep keys in private settings.

Legacy `memorix.yml`, `.env`, and `~/.memorix/config.json` files are still read
for compatibility, but new setup flows and docs use TOML.

---

## Moving model settings into one file

Local text search works without any model key. For models, keep the settings you use in `~/.memorix/config.toml`. Use `[memory.llm]` for memory formation, `[agent]` for Memcode, `[embedding]` for vectors and `[rerank]` for optional reranking. Set `enabled = false` under `[memory.llm]` to disable LLM formation even with credentials present. The interactive settings editor updates selected fields in the user TOML file. Global init no longer scaffolds an extra `.env`.

1. Run `memorix config models` or `memorix config models --json` in the checkout you care about. Inspect each setting's source and the environment variable names. The CLI hides key values and shows only the origin of endpoint URLs.
2. Run `memorix config migrate --global --models` for a **read-only** preview. Review `pending`, `matching` and `conflicts`. Only supported, explicit Memorix model overrides from the process are eligible. Files loaded by the Memorix dotenv loader, generic provider keys, media keys, and inherited model defaults are excluded.
3. To save the missing settings, including API keys in plain text in the user file, run `memorix config migrate --global --models --apply`. A conflict prevents the entire write. No existing field is overwritten. Running the same import twice with unchanged inputs makes no further edits.
4. Remove redundant overrides from your own shell, launcher or CI configuration **only after checking the file**. The importer leaves those settings intact. Restart any running MCP hosts and use `memorix config models` again to check the active source.

Do not put personal credentials into a shared project file or MCP entry. [Client setup](CLIENT_COMPATIBILITY.md) handles how the host starts Memorix independently of which models Memorix uses.

## Thinking levels

In the configuration panel choose **Memcode thinking** for coding or **Memory thinking** for background memory work. These are separate user defaults. In TOML, add the key to each existing table. Do not repeat a table header.

```toml
[agent]
thinking = "off"

[memory.llm]
thinking = "off"
```

Both settings default to `off`. The accepted names are `off`, `minimal`, `low`, `medium`, `high` and `xhigh`. A typo is a configuration error. No additional environment variable is needed. The settings do not enable a disabled model or affect embeddings and reranking.

- In [Memcode](MEMCODE.md), run `/thinking` to see the current model's actual choices. Enter changes the current session. Ctrl+S saves a native Memcode default. For one launch, use `memcode --thinking high`. An explicit CLI or scoped model choice, restored session level or saved Memcode default takes priority over the TOML fallback. The project TOML overrides the user TOML. The agent clamps the preference to the model's supported levels, using the lowest available level when it cannot turn thinking off.
- `memorix config models` shows TOML preferences and their sources. A model may enforce reasoning or only support an on/off switch. Changing a preference does not change open sessions. Restart persistent hosts after editing.
- For an OpenAI-compatible memory connection named `gpt-6-luna`, set `thinking = "xhigh"` under `[memory.llm]` to request `reasoning_effort = "max"`. The lowest enabled level maps to `low`. With `off`, the client omits the field. The gateway decides which levels it honors.
- Background HTTP requests adapt to recognized model and endpoint combinations. Supported [OpenAI](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create) models use `reasoning_effort`. Selected [DeepSeek](https://api-docs.deepseek.com/guides/thinking_mode) models use the thinking toggle and mapped effort. Hybrid [Qwen](https://www.alibabacloud.com/help/en/model-studio/deep-thinking) models use `enable_thinking` on DashScope. Selected [Claude](https://platform.claude.com/docs/en/build-with-claude/effort) models use adaptive thinking and effort controls. [OpenRouter](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens) uses `reasoning.effort` for explicit effort and selected routes that accept `none`. [AI API (aiapi.network)](https://docs.aiapi.network) receives `reasoning_effort = "none"` with `off` for `deepseek-v4.1-flash`, `glm-5.3-flash` and `gpt-6.1-terra`. Unknown gateways retain their existing parameters and provider defaults. An `off` preference cannot guarantee zero reasoning tokens.

## Minimal Example

Run:

```bash
memorix init
```

The init wizard lets you choose:

- `Global defaults` for personal multi-project workflows
- `Project config` for repo-specific overrides

Example `~/.memorix/config.toml`:

```toml
[agent]
provider = "deepseek"
model = "deepseek-chat"
base_url = "https://api.deepseek.com/v1"
api_key = "..."

[memory.llm]
provider = "openai"
model = "qwen3.5-flash"
base_url = "https://dashscope.aliyuncs.com/compatible-mode/v1"
api_key = "..."

[embedding]
provider = "api"
model = "text-embedding-v4"
base_url = "https://dashscope.aliyuncs.com/compatible-mode/v1"
api_key = "..."

# Optional HTTP rerank. Off unless provider = "http".
# [rerank]
# provider = "http"
# model = "rerank-model"
# base_url = "https://api.example.com/v1"

[memory]
inject = "minimal"
formation = "active"
auto_cleanup = true
sync_advisory = true

[git]
auto_hook = false
ingest_on_commit = true
max_diff_size = 500
skip_merge_commits = true
exclude_patterns = ["*.lock", "dist/**"]
noise_keywords = ["format", "typo"]

[codegraph]
exclude_patterns = ["vendor/**", "third_party/**", "generated/**"]
max_file_bytes = 2097152

# Optional: use an already-indexed local CodeGraph only when it is healthy.
external_context = "auto"
# external_command = "C:\\tools\\codegraph.cmd"
external_timeout_ms = 3000

[server]
transport = "stdio"
dashboard = true
dashboard_port = 3210
```

Global `config.toml` is local to your machine and is the normal place to keep
provider credentials. Project `memorix.toml` should be treated as repo config:
override models, switches, and behavior there, but do not commit credentials.

---

## Resolution Order

Memorix normally resolves explicit overrides in this order. Provider-specific keys can also serve as fallbacks after saved settings. Check the active source with `memorix config models`.

1. explicit CLI flags
2. process environment variables, then eligible project `.env`, then user `~/.memorix/.env`
3. project `<git-root>/memorix.toml`
4. global `~/.memorix/config.toml`
5. legacy compatibility files
6. built-in defaults

Environment variables stay available for CI, MCP launchers, and temporary shell
overrides. They are not the default user-facing setup path.

For the HTTP control plane, `MEMORIX_HTTP_MAX_BODY_BYTES` bounds JSON request
bodies at 10 MiB by default and accepts values up to 64 MiB. Keep the default
unless a trusted local client needs larger payloads; this limit is not an
authentication boundary. `MEMORIX_HTTP_AUTH_TOKEN` enables Bearer-token
authentication for every endpoint except `/health`. Non-loopback binds are
refused unless this token is set or the operator explicitly sets
`MEMORIX_HTTP_ALLOW_UNAUTHENTICATED_BIND=1` behind a private network or
authenticated reverse proxy. When bound to loopback, the server requires a
local Host (`localhost`, `127.0.0.1` or `[::1]`, with an optional port).
Browser requests must also have a local HTTP or HTTPS Origin. Native clients
can omit Origin. A proxy forwarding to a loopback listener should set the
upstream Host to the local endpoint.

If you want the simplest setup, configure `~/.memorix/config.toml` once and stop
there. Add `<git-root>/memorix.toml` only when a repository needs different
models, memory behavior, or server defaults.

---

## Configuration Lanes

### `[agent]`

Used by memcode's interactive coding agent.

Common keys:

- `provider`
- `model`
- `base_url`
- `api_key`

This lane follows memcode's agent runtime behavior. `/model`, `/login`, and
agent auth storage still own interactive model switching and login state.
When `[agent]` is omitted, memcode falls back to `[memory.llm]` defaults without
changing its interactive model commands.

### `[memory.llm]`

Used by Memorix background memory intelligence:

- memory formation
- summarization
- deduplication
- optional LLM reranking fallback
- cleanup assistance

Common keys:

- `provider`
- `model`
- `base_url`
- `api_key`

For OpenAI-compatible providers such as DashScope, DeepSeek-compatible gateways,
or internal model gateways, use `provider = "openai"` and set `base_url`.
Memorix uses an explicit provider path as-is: for example,
`https://ark.cn-beijing.volces.com/api/v3` remains `/api/v3`. Only a bare host
without a versioned path receives the convenience suffix `/v1`.

Atlas Cloud is also available as a memory LLM preset in `memorix init` and the
configuration TUI:

```toml
[memory.llm]
provider = "atlascloud"
model = "deepseek-ai/deepseek-v3.2"
```

The preset uses `https://api.atlascloud.ai/v1` and the existing OpenAI-compatible
chat completion transport. Set `ATLASCLOUD_API_KEY` or `MEMORIX_LLM_API_KEY` in
your environment, or store `api_key` in your private global config. Do not put
credentials in project TOML. Explicit `model` and `base_url` overrides still
apply; model IDs must be available in your Atlas Cloud account. The Atlas preset
does not fall back to OpenAI, Anthropic, or OpenRouter environment keys.

This is opt-in background memory processing and may incur API charges. Setting
`ATLASCLOUD_API_KEY` alone does not enable it. Embeddings and memcode's model
registry are unchanged.

Requesty is available as a memory LLM preset in `memorix init` and the
configuration TUI:

```toml
[memory.llm]
provider = "requesty"
model = "openai/gpt-4o-mini"
```

The preset uses `https://router.requesty.ai/v1` and the existing
OpenAI-compatible chat completion transport. Set `REQUESTY_API_KEY` or
`MEMORIX_LLM_API_KEY`; the preset does not fall back to OpenAI, Anthropic, or
OpenRouter environment keys. Model IDs use the `vendor/model` form, for example
`anthropic/claude-sonnet-4-5`. To keep traffic in the EU, set
`base_url = "https://router.eu.requesty.ai/v1"`. Get a key at
https://app.requesty.ai/api-keys.

### API Route memory preset

[API Route](https://www.api-route.com) is available in `memorix init` and the
configuration TUI as an optional memory LLM preset:

```toml
[memory.llm]
provider = "apiroute"
model = "deepseek-v4.1-flash"
```

The preset uses `https://global.api-route.com/v1` and the existing
OpenAI-compatible chat completion transport. Set `API_ROUTE_API_KEY` or
`MEMORIX_LLM_API_KEY`, or store `api_key` in your private global config. Keep
credentials out of project TOML. Explicit `model` and `base_url` overrides
still apply; use IDs from the endpoint's `/v1/models` catalog without adding
an extra vendor prefix.

`API_ROUTE_API_KEY` is used only when this memory preset is selected, and the
preset does not borrow OpenAI, Anthropic, OpenRouter, Requesty, or Atlas Cloud
keys. Setting the key alone does not enable paid background memory processing.
Embeddings and memcode's model registry are unchanged. Image analysis requires
explicitly selecting a vision-capable model; the default is for text memory.

### Cheaper Inference memory preset

[Cheaper Inference](https://cheaperinference.com) is available in `memorix init`
and the configuration TUI as an optional memory LLM preset:

```toml
[memory.llm]
provider = "cheaperinference"
model = "gpt-5.4-mini"
```

The preset uses `https://api.cheaperinference.com/v1` and the existing
OpenAI-compatible chat completion transport. Set `CHEAPER_INFERENCE_API_KEY` or
`MEMORIX_LLM_API_KEY`, or store `api_key` in your private global config. Keep
credentials out of project TOML. Explicit `model` and `base_url` overrides
still apply; use IDs from the endpoint's `/v1/models` catalog without adding
an extra vendor prefix.

`CHEAPER_INFERENCE_API_KEY` is used only when this memory preset is selected,
and the preset does not borrow OpenAI, Anthropic, OpenRouter, Requesty, API
Route, or Atlas Cloud keys. Setting the key alone does not enable paid
background memory processing. Embeddings and memcode's model registry are
unchanged. Image analysis requires explicitly selecting a vision-capable model;
the default is for text memory.

### Runcrate memory preset

[Runcrate](https://runcrate.ai) serves open-weight models through an
OpenAI-compatible API and is available in `memorix init` and the configuration
TUI as an optional memory LLM preset:

```toml
[memory.llm]
provider = "runcrate"
model = "deepseek-ai/DeepSeek-V4.1-Flash"
```

The preset uses `https://api.runcrate.ai/v1` and the existing
OpenAI-compatible chat completion transport. Set `RUNCRATE_API_KEY` or
`MEMORIX_LLM_API_KEY`, or store `api_key` in your private global config. Keep
credentials out of project TOML. Explicit `model` and `base_url` overrides
still apply; model IDs use the `vendor/model` form from the endpoint's
`/v1/models` catalog, for example `zai-org/GLM-5.3` or `Qwen/Qwen3.6-35B-A3B`.
Get a key at https://runcrate.ai/dashboard/api-keys.

`RUNCRATE_API_KEY` is used only when this memory preset is selected, and the
preset does not borrow OpenAI, Anthropic, OpenRouter, Requesty, API Route,
Cheaper Inference, or Atlas Cloud keys. Setting the key alone does not enable
paid background memory processing. Embeddings and memcode's model registry are
unchanged. Image analysis requires explicitly selecting a vision-capable model
such as `moonshotai/Kimi-K3`; the default is for text memory.

### LiteLLM proxy

LiteLLM can provide separate memory chat and embedding aliases through one
proxy URL. Set the aliases to names from your proxy configuration:

```toml
[memory.llm]
provider = "litellm"
model = "gpt-4.1-mini"
base_url = "http://localhost:4000/v1"

[embedding]
provider = "litellm"
model = "emb-small"
base_url = "http://localhost:4000/v1"
```

`LITELLM_API_KEY` is optional for proxies configured without authentication and
is only used for lanes selecting LiteLLM. `memorix init` can list aliases from
`/model/info`; if a restricted/older proxy only exposes `/v1/models`, Memorix
offers those aliases as chat models because that endpoint does not identify
embedding capability. Select an embedding alias explicitly when model metadata
is unavailable.

### Morse memory preset

[Morse](https://trymorse.ai/inference?src=gh-memorix) is an OpenAI-compatible
inference API whose catalog includes open-weight models. It is available in
`memorix init` and the configuration TUI as an optional memory LLM preset.
Morse documents its `Private` tier as zero-retention, while also stating that
a regular API request is not client-side end-to-end encrypted and the relay can
read it before it reaches the inference enclave. Review Morse's
[privacy tiers](https://trymorse.ai/inference/docs/privacy-tiers) and
[FAQ](https://trymorse.ai/inference/docs/faq); stronger TEE/E2EE guarantees
depend on request configuration and model support.

```toml
[memory.llm]
provider = "morse"
model = "z-ai/glm-5.3-flash"
```

The preset uses `https://inference.trymorse.ai/v1` and the existing
OpenAI-compatible chat completion transport. Set `MORSE_API_KEY` or
`MEMORIX_LLM_API_KEY`, or store `api_key` in your private global config. Keep
credentials out of project TOML. Explicit `model` and `base_url` overrides
still apply; model IDs use the `vendor/model` form from the public
`https://inference.trymorse.ai/v1/models` catalog, for example `z-ai/glm-5.3`
or `google/gemma-4-26b-a4b-uncensored`. See https://trymorse.ai/inference/docs.

`MORSE_API_KEY` is used only when this memory preset is selected, and the
preset does not borrow OpenAI, Anthropic, OpenRouter, Requesty, API Route,
Cheaper Inference, Runcrate, or Atlas Cloud keys. Setting the key alone does not
enable paid background memory processing. Embeddings and memcode's model
registry are unchanged. The default model also accepts images, so image
analysis works with the preset default.

### Atlara memory preset

[Atlara](https://atlara.ai) is a local-first, OpenAI-compatible AI API. The
Atlara desktop app runs open models on your own computer, and the same API at
`https://api.atlara.ai/v1` serves them in the cloud. It is available in
`memorix init` and the configuration TUI as an optional memory LLM preset.

```toml
[memory.llm]
provider = "atlara"
model = "DeepSeek-V4.1-Flash"
```

The preset uses `https://api.atlara.ai/v1` and the existing OpenAI-compatible
chat completion transport. Set `ATLARA_API_KEY` or `MEMORIX_LLM_API_KEY`, or
store `api_key` in your private global config. Keep credentials out of project
TOML. Explicit `model` and `base_url` overrides still apply; model IDs are
case-sensitive and listed by `GET https://api.atlara.ai/v1/models` (the key is
required), for example `GLM-5.3` or `qwen/qwen3.8-27b`. See
https://cloud.atlara.ai/docs.

`ATLARA_API_KEY` is used only when this memory preset is selected, and the
preset does not borrow OpenAI, Anthropic, OpenRouter, Requesty, API Route,
Cheaper Inference, Runcrate, Morse, or Atlas Cloud keys. Setting the key alone
does not enable paid background memory processing. Embeddings and memcode's
model registry are unchanged. The default model also accepts images, so image
analysis works with the preset default.

### Hopscotch memory preset

[Hopscotch](https://hopscotchlabs.ai) is an OpenAI-compatible LLM router. It
is available in `memorix init` and the configuration TUI as an optional memory
LLM preset.

```toml
[memory.llm]
provider = "hopscotch"
model = "z-ai/glm-5.3"
```

The preset uses `https://api.hopscotchlabs.ai/v1` and the existing
OpenAI-compatible chat completion transport. It was tested with the default
model `z-ai/glm-5.3`. Set `HOPSCOTCH_API_KEY` or `MEMORIX_LLM_API_KEY`, or
store `api_key` in your private global config. Keep credentials out of project
TOML. Explicit `model` and `base_url` overrides still apply. Requests are
billed to your Hopscotch account, so memory processing with this preset may
incur charges. Model IDs and current details are in the upstream docs:
https://docs.hopscotchlabs.ai/integrations/overview.

`HOPSCOTCH_API_KEY` is used only when this memory preset is selected, and the
preset does not borrow other providers' keys. Setting the key alone does not
enable paid background memory processing.

When `[agent]` is omitted, memcode's agent lane falls back to `[memory.llm]`,
so it also uses Hopscotch, this model and the same key. The fallback is per
field: an `[agent]` section that sets only `model` still inherits the memory
provider, base URL and key. To keep the agent on a different provider,
configure `[agent]` (or the `MEMORIX_AGENT_*` variables) with its own
`provider`, `model`, `base_url` and `api_key`; those settings are kept as
configured.

This preset covers chat models. Hopscotch also serves embeddings at
`/v1/embeddings`, but this preset does not configure embeddings, and memcode's
model registry is unchanged. The default model is text-only, so image analysis
needs an explicitly selected vision model (for example
`google-aistudio/gemini-4-neon`).

### Anubis Router, MartLLM and AI API memory presets

Choose one gateway in `memorix init` or the configuration TUI. All use the
OpenAI-compatible chat transport. The account you choose pays for requests.

| Provider | Endpoint | Default model | Dedicated key |
| --- | --- | --- | --- |
| [Anubis Router](https://anubisrouter.com/docs) (`anubisrouter`) | `https://api.anubisrouter.com/v1` | `deepseek/deepseek-v4.1-flash` | `ANUBIS_ROUTER_API_KEY` |
| [MartLLM](https://martllm.com/) (`martllm`) | `https://api.martllm.com/v1` | `deepseek/deepseek-v4-flash` | `MARTLLM_API_KEY` |
| [AI API (aiapi.network)](https://docs.aiapi.network) (`aiapi-network`) | `https://api.aiapi.network/v1` | `deepseek-v4.1-flash` | `AIAPI_NETWORK_API_KEY` |

```toml
[memory.llm]
provider = "anubisrouter" # or "martllm" or "aiapi-network"
```

Set the matching dedicated key or use `api_key` in your private global
configuration. Keep secrets out of project files. Explicit memory keys,
models and base URLs take precedence. Each preset ignores keys belonging
to other gateways. Memcode can inherit individual memory settings when
agent settings are absent. Configure the agent separately to use another
account. Select a vision-capable model for images. Embeddings have their
own configuration.

### Direct OpenAI model

If no model is specified, the direct OpenAI preset uses `gpt-5.6-luna`, the
[recommended replacement](https://developers.openai.com/api/docs/deprecations)
for `gpt-4.1-nano`. A configured model always wins. Remove a retired model
override or select a model available to your account.

### TrustedRouter memory preset

[TrustedRouter](https://trustedrouter.com) is an OpenAI-compatible LLM router.
It is available in
`memorix init` and the configuration TUI as an optional memory LLM preset.

```toml
[memory.llm]
provider = "trustedrouter"
model = "deepseek/deepseek-v4-flash"
```

The preset uses `https://api.trustedrouter.com/v1` and the existing
OpenAI-compatible chat completion transport. Set `TRUSTEDROUTER_API_KEY` or
`MEMORIX_LLM_API_KEY`, or store `api_key` in your private global config. Keep
credentials out of project TOML. Explicit `model` and `base_url` overrides
still apply. Requests are billed to your TrustedRouter account, so memory
processing with this preset may incur charges. Memory requests carry a fixed
`X-Title: Memorix` header that names the app.

`model` accepts any chat model ID from the public list at
https://api.trustedrouter.com/v1/models, for example `openai/gpt-6.2-sol`,
`anthropic/claude-sonnet-5.5`, `google/gemini-3.8-flash` or
`z-ai/glm-5.3-flash`. See https://trustedrouter.com/docs and create a key at
https://trustedrouter.com/console/api-keys.

`TRUSTEDROUTER_API_KEY` is used only when this memory preset is selected, and
the preset does not borrow other providers' keys. Setting the key alone does
not enable paid background memory processing.

When `[agent]` is omitted, memcode's agent lane falls back to `[memory.llm]`
field by field, so it also uses TrustedRouter, this model and the same key. To
keep the agent on a different provider, configure `[agent]` with its own
`provider`, `model`, `base_url` and `api_key`.

Embeddings and memcode's model registry are unchanged. The default model is
text-only, so image analysis needs an explicitly selected vision model (for
example `google/gemini-4-neon`).

### Xindu memory preset

[Get an API key from Xindu](https://xindu.xyz) and set `XINDU_API_KEY` in
your environment. Select **Xindu** in `memorix init` or the configuration TUI,
or add the following to your TOML configuration.

```toml
[memory.llm]
provider = "xindu"
```

The preset uses `gpt-6.3-astra` and sends memory requests to
`https://xindu.xyz/v1/chat/completions`. To choose another model, set
`model` to an ID available to your account. Requests may incur charges.
Setting the key alone does not select Xindu. Keep API keys out of project files.

The preset reads `XINDU_API_KEY` only for the Xindu API root. If you override
`base_url` to use a proxy, set `MEMORIX_LLM_API_KEY` to a key for that proxy.
Explicit memory credentials take precedence over the preset variable.

An agent that only changes the model inherits the memory endpoint and key.
If you change the agent provider or endpoint, supply its own key with
`MEMORIX_AGENT_API_KEY` or `[agent].api_key`. A different provider uses its
own default model and address unless you set them explicitly. Selecting
Xindu only for the agent does not read `XINDU_API_KEY` from the memory preset.

### OrcaRouter custom endpoint

OrcaRouter works through the generic OpenAI-compatible gateway path. Keep the
provider label as `openai`, set its base URL, and use an explicit model ID:

```toml
[memory.llm]
provider = "openai"
base_url = "https://api.orcarouter.ai/v1"
model = "openai/gpt-4o-mini"

[agent]
provider = "openai"
base_url = "https://api.orcarouter.ai/v1"
model = "openai/gpt-4o-mini"
```

Use `orcarouter/auto` only when per-request routing is intended. For memory
formation, structured output, and embeddings, a fixed namespaced model is more
reproducible. Set `MEMORIX_LLM_API_KEY` and, when using an embedding model
through the same gateway, set `MEMORIX_EMBEDDING_API_KEY` independently.
When the provider is unavailable, Memorix keeps the durable local write and
falls back to its documented heuristic/BM25 paths; it does not treat a remote
provider outage as a storage failure.

### `[embedding]`

Used by semantic/vector search. This lane is intentionally separate from
`[agent]` and `[memory.llm]`.

Common keys:

- `provider`
- `model`
- `base_url`
- `api_key`
- `dimensions`

Provider values:

- `off`
- `api`
- `auto`
- `fastembed`
- `transformers`

If embedding is unavailable, Memorix falls back to BM25/full-text search.

### `[retrieval]`

Chooses the ranker after a query is embedded. Project `memorix.toml` overrides `~/.memorix/config.toml`, same as `[embedding]`. Invalid values are ignored.

```toml
[retrieval]
cjk = "vector"
ascii = "hybrid"
```

- `vector`: rank by the Lance neighbor order and dedupe by memory id. Recency and the affinity tie-break still apply afterwards. If the Lance table has no vectors, search falls back to `hybrid` and the diagnostics record `lance vector index empty; hybrid search used`.
- `hybrid`: the existing Orama hybrid ranker.

`cjk` applies when more than 30% of the query characters are CJK. Everything else uses `ascii`. Defaults are `cjk = "vector"` and `ascii = "hybrid"`. `MEMORIX_RETRIEVAL_CJK` and `MEMORIX_RETRIEVAL_ASCII` override the files.

When an embeddings host answers `GET /api/version` with an Ollama version string, Memorix rewrites that origin's `/v1/embeddings` requests to `/api/embed` and sends `keep_alive: "5m"` unless the request already sets one. The port is irrelevant. Leave `base_url` on `/v1`; a native `/api/embed` base URL does not match the OpenAI parser. Hosts that do not serve Ollama's version endpoint stay on `/v1/embeddings`.
`transformers` is no longer installed by default; install
`@huggingface/transformers` explicitly in the project or global prefix where
Memorix runs if you choose that provider. `fastembed` remains a supported local
provider and is likewise not installed by default.

OpenRouter embeddings can use the official OpenRouter environment variable:

```toml
[embedding]
provider = "api"
model = "qwen/qwen3-embedding-8b"
base_url = "https://openrouter.ai/api/v1"
```

Set `api_key` under `[embedding]` in the user TOML file. For CI,
`MEMORIX_EMBEDDING_API_KEY` overrides that value. The provider-specific
`OPENROUTER_API_KEY` is a fallback for the OpenRouter endpoint.

When `base_url` points at OpenRouter and no `model` is configured, Memorix
defaults to `qwen/qwen3-embedding-8b` (4096 dimensions) instead of the
OpenAI-only default. The equivalent env-var form is
`MEMORIX_EMBEDDING=api`, `MEMORIX_EMBEDDING_BASE_URL=https://openrouter.ai/api/v1`,
`MEMORIX_EMBEDDING_MODEL=qwen/qwen3-embedding-8b`.

Requesty embeddings work the same way with
`base_url = "https://router.requesty.ai/v1"`. Memorix then accepts
`REQUESTY_API_KEY` for the embedding endpoint and, when no `model` is
configured, defaults to `openai/text-embedding-3-small`.

### Large-store retrieval

Memorix does not cap the number of durable observations to make search fast.
For a large store, the runtime keeps the complete records in SQLite and uses
derived indexes for bounded candidate retrieval. The optional LanceDB package
is installed with the package's optional dependencies and loaded only at
runtime; if its native binary is unavailable, SQLite FTS5 and the Orama
fallback continue to work.

```text
MEMORIX_ORAMA_HYDRATION_THRESHOLD=10000   # working-set switch, not a quota
MEMORIX_SEMANTIC_INDEX=auto               # auto | refined | exact | off | orama
MEMORIX_SEMANTIC_INDEX_THRESHOLD=10000    # train ANN index after this many vectors
```

`MEMORIX_SEMANTIC_INDEX=auto` enables the local LanceDB shadow index when the
optional native package is available. It stores vector IDs and filter metadata,
while full memory text remains in SQLite. The semantic index uses HNSW with
scalar quantization after its threshold is reached; before that, its table is
still searchable without a training step. The derived index can be deleted and
recreated by the background vector backfill without affecting durable memories.

`refined` opts into cosine vector search with `refineFactor(3)`,
`ef(max(160, 6 * limit))`, and `nprobes(32)`. Approximate nearest-neighbor
search can miss neighbors. Check results with the actual project filters
and candidate limits used by your workload. `exact` explicitly uses cosine and
bypasses the vector index without creating a new one. Use it as an
exact-search fallback when recall matters. The existing `auto` behavior remains
unchanged. In particular, default L2 and explicit cosine can rank non-unit
vectors differently.

With `MEMORIX_SEMANTIC_INDEX=refined`, `memorix repair index` also builds or
reuses the HNSW/SQ index when the table meets
`MEMORIX_SEMANTIC_INDEX_THRESHOLD`, in addition to its existing optimization.
It does not generate embeddings. The threshold defaults to 10000. An operator
may set a lower threshold for a single maintenance invocation and keep query
processes configured for `refined`. Schedule a maintenance window and back up
the data before maintenance. See [LanceDB semantic index maintenance](PERFORMANCE.md#lancedb-semantic-index-maintenance).

### `[rerank]`

Optional HTTP rerank for thorough search. Off by default.
When `provider = "http"`, Memorix POSTs a Cohere-compatible
`{model, query, documents}` body to `{base_url}/rerank` (or an explicit
`/rerank` path). Any compatible endpoint works — hosted APIs, TEI, vLLM,
or a local gateway. Memorix sends the configured `model` string unchanged.

Common keys:

- `provider` — `off` (default) or `http`
- `model` — user-configured model id (no built-in default). Example:
  `rerank-model`
- `base_url` — API root that serves `/rerank`, for example
  `https://api.example.com/v1` or `http://127.0.0.1:8080`. When unset and
  `provider = "http"`, Memorix inherits `[memory.llm].base_url`.
- `api_key` — bearer token. When unset, inherits the memory LLM key
  (`MEMORIX_LLM_API_KEY`, `MEMORIX_API_KEY`, or `[memory.llm].api_key`)
  only if the effective `base_url` is the same trusted endpoint as
  `[memory.llm].base_url`. A different rerank URL requires
  `MEMORIX_RERANK_API_KEY` or `rerank.api_key`.

Environment overrides (highest priority after CLI flags):

```bash
MEMORIX_RERANK_PROVIDER=http
MEMORIX_RERANK_MODEL=rerank-model
MEMORIX_RERANK_BASE_URL=https://api.example.com/v1
# MEMORIX_RERANK_API_KEY=   # required when base_url is not the memory LLM endpoint
```

If the memory LLM lane already points at the same gateway, you can enable
rerank with:

```toml
[rerank]
provider = "http"
model = "rerank-model"
```

or set `MEMORIX_RERANK_PROVIDER=http` and `MEMORIX_RERANK_MODEL=...`.
Timeout is `MEMORIX_RERANK_TIMEOUT_MS` (default 30000). Thorough search
with at least 3 candidates uses HTTP rerank when configured. On HTTP miss
or timeout, Memorix keeps the original order and does not fall through to
LLM rerank. LLM rerank remains available when HTTP rerank is off, on the
existing thorough/heavy/ambiguous gate.

For explicit `thorough` searches, set `MEMORIX_RERANK_CANDIDATE_LIMIT=10`
to let the HTTP reranker consider up to ten eligible candidates even when
you request five results. The default is five. Only decimal integers from
6 through 10 opt into expansion. Other values keep the default behavior.
The search must already qualify for HTTP reranking and request at least
three results. The setting uses available candidates and does not fetch
more records. It does not expand automatic recall or LLM reranking.

A wider window can send additional titles and narrative excerpts (up to
200 characters each) to the configured endpoint, increasing latency and
provider costs. Unset the variable to restore the default window.

Image analysis (visual description for ingested images) runs on the LLM lane
through an OpenAI-compatible vision endpoint, so it can also use OpenRouter
with a multimodal model — for example `qwen/qwen3-vl-8b-instruct` via
`MEMORIX_LLM_BASE_URL=https://openrouter.ai/api/v1` and
`MEMORIX_LLM_MODEL=qwen/qwen3-vl-8b-instruct`.

### Controlled MiniMax media

Configure optional media in the **user** TOML file. Merge the switches into any existing `[server]` table. They default to off. Enabling either allows the agent to request potentially billable work.

```toml
[media.minimax]
region = "global"
# api_key = "..."
# cn_api_key = "..."
# Optional image_model, video_model, image_base_url and video_base_url

[media.transcription]
provider = "openai"
# openai_api_key = "..."
# For Groq use provider = "groq" and groq_api_key
# model = "..."

[server]
mcp_media_generation = false
mcp_media_transcription = false
```

MiniMax generation is separate from text embeddings. Existing overrides still work:

- `MINIMAX_API_KEY` for the global endpoint
- `MINIMAX_CN_API_KEY` for the China endpoint
- optional `MINIMAX_REGION=global|cn`
- optional image/video model and endpoint overrides for self-managed routing

The CLI is the normal generation path. `memorix_media` can import, attach, and
inspect assets through MCP. Set `server.mcp_media_generation = true` in user TOML or
`MEMORIX_MCP_MEDIA_GENERATION=1` only after you intentionally allow an agent to
create provider-billed output. The default OpenRouter text embedder remains
text-only; Memorix produces a media vector only when a provider explicitly
declares compatibility with that media modality.

Controlled assets default to a 100 MiB import limit. Vision analysis has a
separate 20 MiB cap so a large local file can remain a usable asset without
creating an oversized chat-completions request.

### Controlled audio transcription

For audio, use the user settings above or the matching environment variables below.

- `OPENAI_API_KEY` with `MEMORIX_TRANSCRIPTION_PROVIDER=openai`
- `GROQ_API_KEY` with `MEMORIX_TRANSCRIPTION_PROVIDER=groq`
- optional `MEMORIX_TRANSCRIPTION_MODEL=<provider model>`

The conservative source limit is 25 MiB. The CLI is enabled when a credential
is present. MCP transcription requires `server.mcp_media_transcription = true` in user TOML
or `MEMORIX_MCP_MEDIA_TRANSCRIPTION=1`.

### Controlled PDF text derivation

PDF text extraction is a separate, opt-in derivative lane with no provider
credentials. `memorix media derive-pdf --asset <asset-id>` parses the managed
PDF locally (bundled PDF.js via `unpdf`, system fonts disabled) and stores a
bounded text derivative with page and character limits (`--maxPages`,
`--maxChars`). The MCP `memorix_media` tool accepts `derive-pdf` with the same
bounds, and the derived text only enters normal memory when explicitly
attached.

### `[memory]`

Runtime memory behavior.

Common keys:

- `inject = "minimal"` (`full`, `minimal`, `auto`, `silent`)
- `formation = "active"` (`active`, `shadow`, `fallback`)
- `auto_cleanup = true` schedules startup maintenance, including retention,
  consolidation, long-term memory maintenance and reflection. Background
  [consolidation](API_REFERENCE.md#memorix_consolidate) compares exact
  copies locally and keeps the original rows. Disabling this setting also
  affects the other scheduled tasks.
- `sync_advisory = true`

The same values are available in legacy YAML under `behavior.*`. Existing
`~/.memorix/config.json` behavior settings are retained only as a fallback for
older installs.

#### Automatic prompt recall

For opt-in, checkout-specific connection notes and paired test evidence, see
[Local context and repair evidence](LOCAL_CONTEXT_AND_REPAIRS.md).

In a trusted checkout, add this key to the existing `[memory]` section of
`memorix.toml`. Use `~/.memorix/config.toml` for a user default. Restart any
resident Memorix service and the host after changing settings.

```toml
[memory]
inject = "auto"
```

This requires a [supported prompt hook](CLIENT_COMPATIBILITY.md#automatic-prompt-recall).
It suppresses the ordinary startup brief. A question such as “Which port does
the Orchid worker use?” can trigger local SQLite search in the current project.
At most one eligible note is supplied with its observation ID. Ties, weak
matches and a missing index can leave the prompt unchanged. The agent can
still use MCP to look up more detail. Recovery after compaction is separate.

For imported Git commits, Memorix checks the subject and
indexed concepts before adding context. A shared filename or package name
alone is too weak. An exact code symbol or multiple matching subject words
can qualify one commit. If two leads tie for first place, neither is pushed.
This also applies to Memcode automatic project retrieval. Explicit search
can still show both commits. Personal notes keep their existing access rules.

The note budget is 180 tokens including its label and source. Memorix counts
whole sentences with the selected GPT vocabulary when recognized. For other
models it estimates from o200k with a 30% margin. The host may count differently.
Retrieval itself needs no model key. The host can send delivered text to its
model provider. “Don't use memory” skips this prompt's capture and recall.
It does not disable later events, explicit tool calls or the host's own logs.

Automatic capture and recall have separate policies. A short setting such as
“Remember DEV_PORT=2244” can become a private candidate on capture-capable
hosts. Candidates do not immediately enter shared context. For a decision
that needs to be available immediately, use `memorix_store` explicitly.
Change `inject` back to `minimal` to restore the default, or use `silent` for
no automatic injection. Neither setting removes the capture hooks.

### `[git]`

Git-memory and hook behavior.

Common keys:

- `auto_hook = false`
- `ingest_on_commit = true`
- `max_diff_size = 500`
- `skip_merge_commits = true`
- `exclude_patterns = ["*.lock", "dist/**"]`
- `noise_keywords = ["format", "typo"]` (literal phrases, case-insensitive)

Project identity is still resolved from the real `.git` root. A project
`memorix.toml` is an override file under that root; it does not create or rename
the Memorix project ID.

Sharing a repository name does not link different owners. Startup may still
pair the legacy placeholders `local/foo` and `untracked/foo`. Adding a remote
to the same checkout registers a link using the checkout root. For groups
containing an owner, automatic record migration requires a verified link.
Previously grouped aliases remain in the registry. If an earlier version
combined unrelated projects, preserve the database and registry and compare
them with a pre-merge backup before attempting recovery. Rewritten IDs alone
cannot establish which project owned a record.

### `[codegraph]`

Code State, CodeGraph Memory, and Project Context scan/provider settings.

Common keys:

- `exclude_patterns = ["vendor/**", "third_party/**", "generated/**"]`
- `max_file_bytes = 2097152` (2 MiB per source file by default)
- `auto_refresh = "auto"` (`"always"` or `"never"` can force or disable built-in Code Memory scans)
- `external_context = "auto"` (`"off"` keeps the built-in Lite provider only)
- `external_command = "C:\\tools\\codegraph.cmd"` (optional path when CodeGraph is not on `PATH`)
- `external_timeout_ms = 3000` (bounded local semantic-query timeout; values are clamped to 5 seconds)

Legacy YAML uses `codegraph.excludePatterns`, `codegraph.maxFileBytes`,
`codegraph.externalContext`, `codegraph.externalCommand`, and
`codegraph.externalTimeoutMs` for the same settings.

These patterns extend Memorix's built-in CodeGraph excludes (`node_modules`,
build outputs, worktrees, and similar generated directories). Matching paths are
skipped during CodeGraph indexing and hidden from Project Context / Context Pack
suggested reads. Files larger than `max_file_bytes` are also skipped so a
generated or minified source file cannot monopolize an incremental scan. Raise
the limit only for a repository where that file is intentional source.

Built-in CodeGraph keeps the latest two completed snapshots, removes stale
symbols and dependent edges after a successful refresh, and leaves full
database compaction to explicit maintenance. Normal refreshes never run
`VACUUM`. Setting `auto_refresh = "never"` disables automatic startup and
file-edit scans, including previously queued jobs from those sources.
An explicit CodeGraph refresh remains available.

`external_context = "auto"` is deliberately conservative. Memorix checks for
an already-initialized local `.codegraph` index and uses it only when its status
matches the current project and has no pending changes. It never runs
`codegraph init`, `index`, or `sync`, and it never sends repository content to
a remote service. A valid external response contributes only a small semantic
outline to the current task Workset; raw code is neither copied into the
Workset nor persisted as Memorix knowledge. See
[1.2 Provider Quality](1.2.0-PROVIDER-QUALITY.md) for the complete contract.

### `[server]`

Server and dashboard behavior.

Common keys:

- `transport = "stdio"` — MCP transport that `memorix setup` and
  `memorix repair agents` write when `--mcp` is not given. An explicit
  `memorix serve-http` still runs on HTTP and prints a notice.
- `mcp_url = "http://localhost:3211/mcp"` — URL written for `--mcp http`. Setup
  reads this key, `port` and `transport` from the global config only.
  Without an explicit URL it uses `http://localhost:<port>/mcp`. Use HTTP
  or HTTPS without embedded credentials. Repair preserves a working HTTP route
  owned by the Claude or Codex plugin.
- `port = 3211` — default listener port for `memorix serve-http` when
  `--port` is not given.
- `dashboard = true`
- `dashboard_port = 3210` — default port for `memorix dashboard` when
  `--port` is not given.

### Optional store sync

Configure `MEMORIX_SYNC_*` in the process environment or your personal
`~/.memorix/.env`. Move any existing project-local relay settings there before
upgrading. The project `.env` cannot select a relay, widen a device's project
list or increase the HTTP reranking window. Before enabling a watcher,
preview the result with `memorix sync store status` in the intended scope.

Store sync is disabled unless `MEMORIX_SYNC_PROVIDER` is explicitly set. It
replicates approved project-visible observation events, never the live SQLite
file or its `-wal` / `-shm` companions. The local SQLite store remains the
canonical read/write store. Default scope is the current Git project. Pass
`--scope user` to relay every local project through a separate `user-global`
named per-user namespace. Set the same stable value on that user's devices;
the value is required so operators sharing one remote cannot silently share a
default namespace.

```text
MEMORIX_SYNC_PROVIDER=fs|github|s3|postgres|cloudflare
MEMORIX_SYNC_USER_NAMESPACE=your-stable-user-id   # required with --scope user
MEMORIX_SYNC_PROJECTS=org/app,org/site            # optional, per device
MEMORIX_SYNC_CAPTURES=off|candidates|all          # optional, per device, default off
MEMORIX_SYNC_CAPTURE_DAYS=7                       # optional, 1-365
```

`MEMORIX_SYNC_PROJECTS` limits which projects this device exchanges. Notes of
other projects are neither sent nor stored, and new notes of a listed project
follow automatically. Removing a project from the list stops the exchange but
deletes nothing, neither here nor on the relay or other devices. Adding one
later also fetches its earlier notes that are still on the relay. Leave the
variable unset to allow every project; a list that names no project is an error.
The list filters local imports and exports. Anyone with read access to the
relay can still read all its batches. Use separate relays for different trust
boundaries. Only credentials recognized by the built-in filter are redacted
in outbound copies. Prior relay data is unchanged. Rotate previously exposed
credentials and check backups before resuming sync.

#### Automatic captures

Automatic hook captures stay on the device that recorded them. To exchange
them between your own devices, set `MEMORIX_SYNC_CAPTURES` on each of them:

- `off` (default) neither sends nor stores captures.
- `candidates` exchanges captures that await review.
- `all` also exchanges short-lived traces such as routine command results.

Any other value is an error. Only records written by the hook handler and not
yet promoted qualify. Private, team and agent-targeted notes, handoffs and
orchestration records stay local. Captures can contain prompts, commands and
file excerpts. Redaction matches known credential patterns and cannot catch
every secret. Enable this only on a relay that nobody else can read.

- **Upgrade every device first.** Versions without this setting stop pulling
  at the first batch with a capture. Turning the setting off again does not
  remove that batch from the relay.
- A copy keeps its private visibility and admission state. As on the
  recording device, normal search, session start and the dashboard do not show
  it. Automatic qualification on the recording device does not publish the
  capture as project knowledge. After review, save the decision as a separate
  project observation. Other devices never promote a copy themselves.
- A device with a lower setting skips captures and counts them in
  `capturesSkipped`. Raising the setting later fetches the skipped captures
  that are still on the relay.
- Turning the setting off deletes nothing on other devices. Retention archives
  each copy locally. Deleting an exchanged capture also deletes its copies,
  even while the setting is off.
- `MEMORIX_SYNC_CAPTURE_DAYS` limits how old a capture may be when it is first
  sent. It does not remove anything from the relay.

Plan for volume. In a synthetic test, 100,000 captures took 140 to 295 MiB in
197 to 415 batches, so the 128 MiB of the Cloudflare relay hold roughly 43,000
to 92,000. It also stops at 4,096 batches, and frequent small syncs use one
batch each. With cleanup off, the relay never evicts events. When it is full, pushes fail for
project notes too until you compact it. Compact only up to batches that every
device has already applied. Other relays have no limit built into Memorix, so
watch their size yourself.

The filesystem relay needs `MEMORIX_SYNC_FS_ROOT`. The GitHub relay needs a
private relay repository and token:

```text
MEMORIX_SYNC_GITHUB_REPO=owner/repository
MEMORIX_SYNC_GITHUB_TOKEN=...
MEMORIX_SYNC_GITHUB_BRANCH=memorix-sync        # optional
```

For S3-compatible storage, set the usual bucket/endpoint/credentials/region
variables and optionally put all Memorix objects below a shared-bucket prefix:

```text
MEMORIX_SYNC_S3_BUCKET=...
MEMORIX_SYNC_S3_ENDPOINT=...
MEMORIX_SYNC_S3_ACCESS_KEY_ID=...
MEMORIX_SYNC_S3_SECRET_ACCESS_KEY=...
MEMORIX_SYNC_S3_REGION=auto
MEMORIX_SYNC_S3_PREFIX=memorix       # optional, relative key prefix
```

For a self-hosted Cloudflare Worker backed by D1, see the
[Cloudflare relay setup and cost limits](../deploy/cloudflare-sync/README.md).
This is a separate provider from S3-compatible R2.

S3-compatible and Postgres details are documented in the multi-device sync
[plan and acceptance contract](MULTI-DEVICE-SYNC-RESEARCH.md). Credentials are
read from the process environment and are never written to project config or
sync event bodies. A copied data directory must be rotated before it can
publish:

```bash
memorix sync store device rotate
```

For automatic sync, run `memorix sync store watch --scope user --interval 300`
in a process supervisor with the same opt-in relay settings. It does not
install a service or start automatically with Memorix. Use one watcher per
local data directory and add `--pull-only` on devices that must not upload.
Each watcher waits for the previous run to finish. After consecutive errors,
it doubles the wait up to one hour and resets the interval on success.
If a pull would replace an unshipped local edit or undo a local deletion,
it stops without acknowledging the incoming batch. Keep the local changes;
resolve the conflict before relying on a pull-only replica to be current.
The watcher uses the current Node.js heap settings; set `NODE_OPTIONS` if
it needs a larger heap.

#### Acknowledged relay cleanup

A relay keeps every event until someone removes it. `MEMORIX_SYNC_CLEANUP` lets
the filesystem and Cloudflare relays remove events that every participating
device has applied. It is off by default.

```text
MEMORIX_SYNC_CLEANUP=acknowledge   # report what this device has applied
MEMORIX_SYNC_CLEANUP=auto          # also clean up, at most every six hours
```

Set `acknowledge` on every device, including pull-only ones, and `auto` on at
least one device that has write access. `auto` runs after a sync that both
pushes and pulls. To clean up by hand instead, preview and then confirm:

```bash
memorix sync store compact --acknowledged --dry
memorix sync store compact --acknowledged --yes
memorix sync store device list
memorix sync store device retire <device-id>
```

Pass the same `--scope` as for the sync itself. A device confirms events on the
run after it applied them. The preview names whatever keeps events on the relay:

- a device that is behind, for example because it is offline
- a device that sent events but never acknowledged any, such as an older release
- fewer than two acknowledging devices

A device that is gone for good, or an id replaced by `device rotate`, blocks
cleanup until you retire it. A pull-only device on an older release sends
nothing and cannot be seen, so upgrade it first. It stops with an error instead
of continuing with missing notes.

After a cleanup the relay no longer holds the full history. A new device, a
retired one that missed events, or a device whose `MEMORIX_SYNC_PROJECTS` list
changed is refused rather than given a partial set. To bring it up to date:

1. Send its own unsent notes with `memorix sync store push --push-only`.
2. Back up its data directory. Stop Memorix on an up-to-date device with the
   same sync settings and copy that data directory over.
3. Run `memorix sync store device rotate` on the copy, then sync.
4. Retire the previous device id if the relay lists it.

A database restored from a backup is refused when the relay already holds newer
events from it. Rotate its device id, sync, and retire the old id.

On the filesystem relay, reporting a position and deleting share one lock, which
the operating system releases if a process dies. Such a lock is only dependable
on one running machine with a local disk. Acknowledged cleanup, automatic or by
hand, therefore deletes nothing on a network share or an unknown filesystem, nor
while an active device last synced from another machine, and names the device.
After a restart, every device may have to sync once before cleanup continues.
Syncing itself is not affected. Do not enable cleanup on a local folder that other
machines also reach, for example through a synchronization tool: a known device
that is restored on another machine is only noticed once its report arrives. Use
the Cloudflare relay to clean up between machines; it checks and deletes in one
database transaction. The S3, Postgres and GitHub relays do not support
acknowledged cleanup.

`compact --through` stays available, but it does not check acknowledgements and
leaves no marker for new devices.

Use `memorix sync store status --json` first. It reports the current project
namespace, eligible/excluded records, pending outbox work, and conflicts without
creating a remote branch or uploading anything.

### `[hooks]`

- `host_timeout_seconds = 45` sets a whole number of seconds from 1 to 600
  in the user configuration. Run setup again to apply it to the generated
  hook entries or copied bundles. It applies to existing timeout fields,
  OpenCode, Pi, Oh-my-Pi, OpenClaw and Hermes. Gemini CLI retains its own
  timeout policy. Without an override setup uses at least 30 seconds and
  allows a five-second margin over the Memorix hook timeout. The default
  internal hook deadline is 20 seconds. Keep any explicit host timeout higher.

### Reserved sections (parsed, not yet enforced)

These sections exist so future releases do not need a config format change.
Today no runtime behavior reads them; set them only as forward-looking notes.

- `[team]` (`enabled`, `workspace_collection`) — coordination defaults.
- `[hooks]` (`native_memcode`, `external_agents`) — hook bootstrap policy.
- The former `mcpServers` key in `memorix.yml` was removed: no code ever
  consumed it, and Memorix is not an MCP aggregator. Unknown keys are
  ignored, so old files keep loading.

---

## Compatibility

These files are still read when TOML is absent or incomplete:

- legacy project `memorix.yml`
- legacy user `~/.memorix/memorix.yml`
- project `.env`
- user `~/.memorix/.env`
- legacy `~/.memorix/config.json`

New commands should create TOML. Existing users do not need to migrate
immediately.

Useful commands:

```bash
memorix config path
memorix config models
memorix config get agent.model
memorix status
```

For a **new** user file only, the legacy conversion below serializes resolved settings, including credentials. Run it outside shared checkouts. For the narrower preview and import into an existing file use [model migration](#moving-model-settings-into-one-file).

```bash
memorix config migrate --global
```

To create a project override file without writing local credentials:

```bash
memorix config migrate
```

`memorix status` shows the active project, search mode, and resolved
configuration lanes with sensitive values redacted.
