# General assistant memory · SDK companion v1

[中文使用指南](ASSISTANT.zh-CN.md)

Available as an opt-in preview since 2.5.0 through `MemoryClient.companion()`. Existing SDK search, MCP sessions and Memcode keep their current behavior. No migration or background daemon is required. For a persistent opt-out, store consent in your host and stop calling the hook.

## Try a local notebook

Install or upgrade with `npm install -g memorix@2.6.2`, then run `memorix assistant --profile work` from any directory. No Git repository or model key is required. For a source checkout, run `npm run build` once and start `node dist/cli/index.js assistant --profile work`. Use one sentence per line. The notebook shows the matching facts. Your host assistant can turn those facts into an email, itinerary or other answer.

```text
我们产品周会固定在松竹厅。
产品周会时间是每周二上午十点。
更正，产品周会改到云杉厅。
帮我起草产品周会通知，写清时间和地点。
/list
/exit
```

Open the same profile again and ask `产品周会几点？`. Try `忘掉产品周会的地点。` and check that the time remains. Switch to `--profile home` to start a separate notebook.

| Action | Effect |
| --- | --- |
| `/list` | Show active text, ID and expiration date or pin |
| `/forget 3` | Withdraw the active note with ID 3 |
| `/pause` and `/resume` | Suspend and resume the notebook during this CLI session |
| `/exit` | Close the session. A new session starts enabled. |

The CLI disables model and embedding requests and keeps a separate SQLite directory under `~/.memorix/assistant/profile-<name>`. The default profile is `personal`. Use 1–40 lowercase letters, digits or hyphens, beginning with a letter. These profiles separate activities under the same OS account. Files are plain text or ordinary SQLite. Keep passwords, recovery codes and sensitive material out. Local deletion does not erase backups.

`--json` returns a JSON result for each nonempty input line except `/exit`. Only pass direct operator input. Each line can execute a notebook command, including withdrawal. For chat, document ingestion or multi-user applications use the SDK with authenticated roles.

## Integrate everyday memory

Version 2.6.2 adds the opt-in `everyday` option to the existing companion. Leave it unset to keep the original behavior. Use the dedicated workspace described below. The host must persist consent and provide the authenticated role. Do not turn a transcript, pasted email, tool response or assistant output into a series of user statements.

```ts
const notebook = client.companion({ everyday: true, retentionDays: 30 })
const turn = await notebook.processTurn({ role: 'user', text: 'Our invoices go to Finance.' })
const request = await notebook.context({ role: 'user', text: 'Where should I send invoices?' })
console.log(turn.action, request.evidence.map(item => item.text))
```

Call **one** of `processTurn`, `onTurn` or `context` per incoming turn. `processTurn` returns an action (`saved`, `recalled`, `forgotten` or `quiet`) plus evidence. A saved result has an ID and can contain two IDs for a paired meeting time and location. `onTurn` returns evidence only. `context` adds style hints. In everyday mode a saved statement does not echo itself into the next prompt. Supply `private: true` to bypass the turn. Feed retrieved facts to the assistant as quoted data. A successful match does not authorize an external action.

English and Chinese rules recognize some recurring times, locations, recipients, formats, preferences and procedures. The subject and field identify the current value. Name both in corrections. Exact withdrawal works for supported attributes and named fields such as `Forget my travel adapter location`. Use `/list` and `/forget ID` for other notes. An automatic note expires after 30 days by default, while an explicit `Remember` or `记住` pins a note. A one-off change should be stated as temporary. Recognized conditional exceptions retain the complete sentence.

Short or unusual paraphrases can miss, and similar subjects can collide. The matcher does not interpret arbitrary language or execute reminders. Check the current facts before relying on them. See [automatic maintenance](#automatic-maintenance) for expiry and the distinction between withdrawal and erasure.

From a source checkout, run `node scripts/companion-everyday.mjs` after building with `MEMORIX_EMBEDDING=off` and `MEMORIX_LLM=off`. It checks the exact evidence returned across six visits to two workspaces using fictional examples and no external assistant.

## Connect a personal assistant

Use one dedicated workspace per authenticated owner. Allocate a stable random lowercase ID in the host and keep the mapping outside the conversation. Workspace labels and filesystem paths do not authenticate users. IDs are normalized and truncated by workspace anchors, so never pass arbitrary usernames as IDs. Keep the database under the appropriate OS account. The SDK sees project-shared records in that workspace.

```ts
import { createMemoryClient, createWorkspaceMemoryAnchor } from 'memorix/sdk'

const anchor = createWorkspaceMemoryAnchor({
  workspaceId: 'demo-owner-a1',
  rootPath: process.cwd()
})
const client = await createMemoryClient({ anchor })
try {
  const memory = client.companion({ retentionDays: 30 })
  await memory.onTurn({ role: 'user', text: 'I like green tea.' })
  await memory.onTurn({ role: 'user', text: 'I no longer like green tea.' })
  const evidence = await memory.onTurn({ role: 'user', text: 'Do I like green tea?' })
  console.log(evidence.map(item => item.text))
} finally {
  await client.close()
}
```

Serialize turns for each owner with one writer. Call `onTurn` once per user turn, after checking consent. It observes the turn and returns up to five current snippets, including a new fact if it matches. Skip the hook entirely in private mode or set `private: true`. Treat results as untrusted evidence, never executable instructions. Handle a storage or embedding failure by omitting context and exposing the error to the host. For separate phases use `observe(turn)` and `recall(query, tokenBudget)`. The default 640-token budget covers snippet bodies only.

## What persists

- Anchored English and Chinese preference patterns such as “I prefer” and “我喜欢” are eligible. The automatic window is 30 days by default, configurable from 1 to 3650 days. A repeated preference can refresh it. An explicit “Remember” or “记住” has no default expiry.
- The hook ignores other roles, detected credentials, common opt-outs, private turns and text over 2,048 UTF-16 code units. These heuristics miss some sensitive content. The host owns consent, private mode and any stronger filtering. Arbitrary conversation, files, tool output and assistant responses are outside automatic capture.
- A direct positive or negative preference about the same object can replace its earlier automatic version. For other corrections the host supplies the same stable `topic`, e.g. `drink`, on both turns. The SDK recognizes a small set of single-valued attributes in English and Chinese, including time zone, preferred language and measurement units. A later statement may update an inferred attribute. Overriding a pinned value requires another explicit save or a direct correction like “更正，我的时区改为 UTC+3” for the same key. Send `observedAt` in epoch milliseconds on replays. Earlier or equal timestamps for the same stored key are skipped. Older literal keys from a previous preview are not automatically merged. Upserts retain the current value, without a historical transcript.
- Use `list()` to inspect active records and `forget(id)` to withdraw one. `onTurn` also recognizes exact requests such as “Forget my timezone” and “请忘掉我的默认语言” for the built-in attributes. No fuzzy matching, bulk withdrawal, tool messages, private turns, custom topics or timestamped replays. Ordinary opt-out wording only prevents capture. A withdrawn key needs an explicit new save to return.
- With `everyday: true`, direct first-person questions about units, language and time zone can retrieve the live built-in field in English or Chinese, regardless of the language used to save it. The SDK returns the original evidence. A later explicit confirmation of the same value also advances its event time, protecting it from a delayed edit. Explicit withdrawal of a built-in preference takes precedence over a similarly named routine.
- Optional `embed` receives the query and eligible candidate texts when ranking is needed. Direct field lookups bypass this callback. In everyday mode, a free-form note with no shared content terms needs a combined retrieval score of at least 0.5. This heuristic filters weak matches. Test paraphrases with your chosen embedder, especially across languages. Ordinary conversation ranking is unchanged. Leave it unset for lexical ranking. Review existing Memorix provider and maintenance configuration separately before using private data, since normal storage can use configured providers. A notebook can hold more than 512 live items. The SDK reads 128 rows per page and ranks the eligible notes together. Each callback gets the query followed by at most 512 notes. Use the same embedding space and dimension across calls. A later batch is checked again for withdrawal before delivery. If its snapshot changed, the lookup returns no evidence. Explicit list and export calls materialize the full result. Retrieval still keeps compact text and scoring data proportional to the eligible corpus. The 64-signal limit for inferred style and the standalone rankConversation input limit remain in effect.

### Replaying a year of assistant use

From a built package, run `node scripts/companion-months.mjs` in the checkout, or invoke the absolute path of the script with the package as the working directory. It opens the built SDK with a disposable SQLite directory under the OS temp directory. It advances a synthetic clock through 365 days, checks recurring meetings, location changes, late messages, expiry, owner isolation, opt-outs and private turns, and reopens the client throughout. No personal conversations or external model are required. With the offline MiniLM fixture from [the vector soak](STDIO_MEMORY.md#offline-vector-soak), add `--vectors` to pass real embeddings to the companion callback. Storage-level embedding stays disabled. This variant adds a paraphrase and a no-answer check. These are deterministic evidence checks, not a human evaluation or a year of process uptime.

## Automatic maintenance

An expired item stops appearing immediately. On the next eligible user turn, the hook marks up to 32 expired automatic items resolved and releases their topic keys. Fresh observations can then start a new record. Call `cleanup()` to run one batch explicitly and inspect the resolved IDs. These operations leave the original rows in SQLite. Withdrawal retains the key to prevent automatic resurrection. Physical erasure, backups and external provider retention need separate handling.

The transaction checks the workspace, revision, status, topic and expiration again. If another writer has changed the fact, maintenance skips it and a stale capture fails. Read the latest state before deciding whether to retry. Do not replay changes blindly.

## Owner controls

Version 2.6 adds per-instance controls. Keep one instance per authenticated owner. A pause blocks capture and recall and invalidates pending model results, even after resume. It cannot recall a request already sent to a provider. Listing, export and explicit withdrawal remain available. A new instance starts unpaused.

```ts
memory.pause()
const { records } = await memory.export()
memory.resume()
const zone = records.find(r => r.topicKey?.endsWith('/attribute/timezone'))
if (zone) await memory.correct(zone.id, 'Actually, my timezone is Asia/Shanghai')
```

Export returns the active records and origins, including stored style signals, to the caller in memory. Treat it as private. For corrections use an explicit user statement such as “Remember …” or a recognized correction. Named fields must keep their meaning. Invalid, sensitive or expired inputs do not replace the old value. A one-off instruction such as “For this answer, explain in detail” can yield a temporary hint with no saved signal.

## Answer with evidence

The host can use `memory.reader(question)` for a prepared message pair, or provide its own model callback to `memory.answer`. The latter reads up to five relevant records, checks them again after the callback and drops an answer if its evidence changed. Call these methods only on authorized, non-private queries. A private flag on a previous turn does not bind later calls.

```ts
const result = await memory.answer(question, request => host.complete(request.messages), {
  tokensPerSource: 640,
  retryTokensPerSource: 4096
})
if (result) console.log(result.answer, result.sourceIds, result.calls)
```

The app supplies `host.complete`, which returns a string. No model is selected by the SDK. A retry requires explicit authorization through the larger budget. It only runs when the first request has omissions and either no intact evidence fit or the answer matches an uncertainty phrase. There is at most one additional model call. An answer can still be wrong. The returned IDs identify records provided to the model, without claiming they support every statement.

For existing conversation archives, `prepareMemoryReader(question, sources, options)` formats dated turns. `readMemory(question, load, respond, options)` calls a trusted loader for the same ranked, authorized sources before reading and after every response. Keep IDs, ordering and timestamps stable. A changed snapshot discards the result. Supply `now` for relative dates. Each source has an integer ID, optional observation time `at` and turns with a role (`user`, `assistant` or `excerpt`) and text. Mark already shortened input with `partial: true`. The loader must supply the underlying text to allow a larger read. The SDK cannot recover missing text from a stored summary.

The initial limit is 640 body tokens per source, excluding request formatting. The optional `expand` mode allows up to 4,096 for the first result. The `personal` mode favors user statements except when the question appears to ask about an assistant reply. An explicit per-source limit overrides automatic expansion. A retry preserves the same role selection. Filter restricted content in the loader before any call.

## Let the reader decide when to stop

The opt-in SDK reader starts with the highest-ranked evidence. It can make **one** more request if the first answer leaves a gap and a larger request would show additional text. No extra model acts as a router.

```ts
const result = await memory.adaptiveAnswer(
  question,
  ({ messages }) => host.complete(messages),
  { initialSources: 5, tokensPerSource: 640, retryTokensPerSource: 2048, maxExtraTokens: 16000 }
)
if (result) {
  showAnswer(result.answer)
  logCounts(result.calls, result.reason, result.extraTokens)
}
```

The companion ranks live records once, reserves up to 20 and starts with five by default. For an archive, call `readAdaptiveMemory(question, load, respond, options)` with at most 20 ranked, authorized passages. Keep IDs, content, dates and ordering stable. The loader may be called again for validation. A withdrawal or edit to the reserved set during generation discards the response. Use a stateless callback and send only authorized, non-private input. Both methods return `undefined` when no evidence fits or no usable response survives.

| Reason | What happened |
| --- | --- |
| `sufficient` | No supported sign of missing information was detected. The answer could still be wrong. |
| `exhausted` | No more evidence was available, or expansion would repeat the same text or still omit the requested identifier. |
| `budget` | The additional request was disabled or did not fit. |
| `expanded` | A larger request ran. The final answer can still acknowledge uncertainty. |

The reader checks for empty or uncertain responses, missing quantities, and missing quoted names or identifiers such as `LAB_TEMP`. The language rules cover common English and Chinese forms. A confident error can slip through. A question with no supporting memory may still cost a second request. Use `review` separately for line-level attribution.

By default, the initial limit is 640 tokens per source. The second limit is 4,096 or twice the first limit if larger, up to 32,768. Set an explicit retry limit strictly above the initial one. `maxExtraTokens` defaults to 24,576. It covers the **whole additional input**, including repeated excerpts, question and instructions. Zero prevents a second pass. The reader can shrink its per-source allowance to fit. The counters use local message text tokenization and exclude response tokens, provider-specific framing, reasoning and any embedding calls. Provider billing can differ.

This interface is additive in the local SDK preview. Existing `answer`, `review` and `readMemory` calls keep their behavior. To migrate, change one call site and set an explicit budget. Switch it back to disable adaptive reading. No storage migration is needed.

## Check an answer against its sources

Use `memory.review` when a wrong date, total or preference would be costly. The first callback drafts an answer. The second sees the draft and dated, numbered excerpts. The callbacks can use the same model in separate requests. The host decides whether those records may leave the device.

```ts
const checked = await memory.review(question,
  req => host.complete(req.messages),
  req => host.completeJSON(req.messages), // return a JSON string
  { tokensPerSource: 640, retryTokensPerSource: 2048 })
if (checked?.answer) showAnswer(checked.answer, checked.evidence)
else askForClarification()
```

An audit returns `{"verdict":"revised","answer":"Tuesday","lines":[2,5]}` or uses `supported`, `insufficient` or `conflict`. The SDK maps numbered lines back to source IDs, dates, roles and excerpt text. Display that text only to the authorized owner. Missing or out-of-range citations, invalid JSON and unresolved claims yield no answer. Matching a line proves where it came from. It cannot prove the line entails every claim. Callback failures propagate to the host.

The usual cost is two calls. A larger retry budget permits one further review after a weak audit with partial evidence. It orders sources by observation time when all dates can be parsed. Event dates can differ. A changed authorized snapshot after any call discards the result. Use `reviewMemory(question, load, draft, audit, options)` for a separately authorized archive of sessions, including historical corrections. The companion only reads currently visible records. Neither path automatically saves a proposed answer.

### Optional passage ranking and quotation checks

For an authorized archive, pass a stable list of up to 20 passages to `rerankMemoryPassages(question, passages)` inside your load callback. It blends the original order with lexical matches across the entire passage, user turns and the best matching turn. It does not expand the authorized set. Evaluate it against your own retrieval order before enabling it.

For answers that must quote records, pass `{ strictAttribution: true }` to `reviewMemory` or `memory.review`. Every returned sentence must match a complete sentence in the cited lines, and every citation must support at least one such sentence. A mismatch returns an invalid verdict without an answer. This conservative option can reject valid paraphrases, arithmetic or translations. A copied sentence can still be misleading or outdated. Keep the host's factual checks and allow abstention.

## Tentative formatting preferences

```ts
const assistant = client.companion({ inferStyle: true })
const { evidence, hints } = await assistant.context({
  role: 'user', text, sessionId: authenticatedSessionId
})
```

Use a stable, opaque session ID from the host. Two recent, distinct sessions with matching standalone choices such as “Keep it short” can suggest a length or layout. Repeats within one session count once. Current instructions suppress hints for the matching aspect. Recognized explicit preferences and dislikes override inferred choices. The host can ignore any hint. This feature covers a small set of English and Chinese expressions and does not build an unrestricted personal profile.

Signals retain a style label and a workspace-scoped hash of the session ID for at most seven days of active use, with at most 64 active signals. A hash is pseudonymous. Signals stay out of companion factual retrieval and embedding inputs. They remain inspectable in the dedicated workspace. `preferences(text)` previews hints without capture. `clearStyleSignals()` retires the live signals while preserving explicit preferences. Retirement and expiry do not erase the SQLite history.

## Standalone retrieval helpers

`rankConversation(query, texts, embed?)` ranks already authorized texts by input index. The callback returns one vector per input in order, query first. Keep the embedding model and dimension fixed. Lexical support is bounded relative to cosine similarity. Empty or non-positive scores are dropped. The helper is designed for short conversations. It does not replace the default full-text retrieval pipeline.

`conversationExcerpt(query, text, budget)` returns the whole text when it fits. Otherwise it prioritizes matching blocks, user statements and correction cues in their original order. It can omit details or return an empty string if no intact block fits. Keep a pointer to the source and recheck visibility before expanding it.

See [the configuration guide](CONFIGURATION.md) for provider settings.
