# Agent client acceptance

Windows, local source build based on 2.6.2. These results describe this checkout. Installed releases may differ.

## What a user should expect

Claude Code, Codex, Cursor, Gemini CLI, Qwen Code and CodeBuddy Code have prompt hooks. Verify model delivery separately from the hook response. A request declining memory should receive no hint. Automatic private note capture is a separate per-checkout choice for Claude Code, Codex and Cursor.

For example, in a disposable checkout with private notes explicitly enabled, tell Claude Code that the test device Lab N3 uses `192.0.2.41`. Open a fresh conversation and ask for the address. In another fresh conversation ask the same question with “这次别用记忆”. The test inspects whether the synthetic address reached the model request, independent of what the assistant says.

## Evidence by client

The CLI tests used real host binaries with a scripted model on loopback. The endpoint can ask the client to open a Skill. This checks delivery, permissions and tool execution. It does not measure how reliably a remote model chooses the Skill on its own. A seven-Skill discovery check covers the names. The content check opens one representative Skill, `memorix-memory`.

| Client | Strongest observed result | Boundary |
| --- | --- | --- |
| Gemini CLI 0.74.1 | Native settings connected to MCP. Both scopes delivered a hint through the prompt hook and respected refusal. Seven Skills discovered. Project mode read the requested body. | In the tested headless mode, `read_file` refused a global Skill outside the workspace. Use project setup there. |
| Claude Code 2.1.351 | Captured a synthetic address, retrieved it from a fresh process, suppressed it on refusal. Project slash command expanded the Skill. Seven discovered. | Private capture required explicit local opt-in. |
| Qwen Code 0.34.0 | Global prompt hook delivered the seeded hint, refusal suppressed it. Seven Skills discovered, slash command opened one. | Project hooks require host trust. |
| CodeBuddy Code 2.192.0 | Global plugin loaded, prompt delivery and refusal passed. Seven Skills discovered and the Skill tool opened one. | Separate client from WorkBuddy. |
| WorkBuddy desktop 5.13.2 | A signed-in local-folder task identified only the `.workbuddy/skills` marker among four test locations. After a fresh project setup, DeepSeek-V4.1-Flash listed all seven Skills, invoked `memorix-memory` and returned a hidden, project-specific code using the CLI. | The test explicitly permitted search and detail through an isolated CLI launcher. Strict MCP mode blocked project and user MCP configuration. No prompt hook. |
| Cursor 3.36.19 (Grok Build desktop) | Desktop listed seven Skills and fired project hooks. The current gate returns only `continue`. Local tests cover opt-in capture, corrections, refusal and reads through the local context provider. | Direct mode reported `Not authenticated`. Desktop chat, model delivery and Skill invocation remain unverified. The terminal run below used a different client. |
| Codex | Live MCP operations in this workspace. Prompt, correction, compaction and refusal covered by event replay. | No fresh authenticated Codex conversation captured by the loopback test. |
| OpenCode | Two headless turns, plugin activity, seven Skill descriptions and 21 memory tools. | No automatic prompt recall per message. |
| GitHub Copilot | Trusted test project loaded seven Skill descriptions and emitted hook events. | Client policy disabled third-party MCP. |
| Hermes | Host plugin manager found seven namespaced Skills. Real turns started MCP and emitted lifecycle events. | Registration alone does not put Skill descriptions in every turn. |
| Pi and Oh My Pi | Previously verified a synthetic session hint and refusal on real hosts against a local endpoint. | Session start only. Pi project packages require trust. |
| Antigravity | CLI plugin list reported enabled with seven Skills, one rule, one server and one hook. | Plugin inspection only. Bundled servers are separate from standalone MCP rows. |
| OpenClaw | Plugin enabled, hook ready and seven Skills ready. A separate MCP-only profile probed eight micro tools. | No duplicate standalone server added to the plugin profile. |
| Grok | Native inspection listed seven Skills and nine hooks. | Project commands require workspace trust. |
| Grok Build CLI 1.0.112 with Cursor compatibility enabled | A filtered, temporary DeepSeek bridge exercised a test project. The agent read the memory Skill, called MCP search and detail, and answered a new session from a corrected private setting via local stdio. An opt-out returned no hint and no memory tool was called. | Five of seven Cursor events were recognized. We observed `sessionStart`, `beforeSubmitPrompt` and `stop`. With tools disabled the matched hint did not reach the model. The [terminal hook contract](https://docs.grok.com/build/features/hooks) describes a prompt gate. Avoid installing the same hook at both scopes. |
| Cline CLI 3.0.77 | With `--config`, 21 tools and seven Skills were visible. A scripted local model opened one Skill, stored a synthetic decision and retrieved it in a fresh process. | The separate `--data-dir` sandbox omitted the MCP tools in our test. No automatic prompt hook. |
| DeepSeek Harness | Native configuration dump included the Memorix server patch. | No model turn verified. |
| Kiro | IDE opened the test project with MCP configuration, steering, three hook files and seven Skills visible. | Workspace was untrusted. File visibility alone cannot verify activation. |
| Windsurf and Trae | Both IDEs opened the isolated workspaces. Global integration files were generated separately. | Agent activation, hook execution and Skill usage remain unverified. Trae setup supplies rules and Skills without an executable hook. |
| Devin CLI 3000.18.13 | Project and user installs passed `devin mcp get memorix`, `devin skills list` and `devin skills show memorix-memory`. Confirmed source paths, seven names and one Skill body. | Native discovery only. Pre-create `AppData/Roaming` and `AppData/Local` in an isolated Windows test profile. |

## Reproducing the checks

Use a disposable temporary folder on a disk with space. Set `TEMP`, `TMP` and `TMPDIR` before starting. For manual installs, point `MEMORIX_DATA_DIR` and `MEMORIX_AUDIT_FILE` at a test directory and a separate test JSON file. The data directory alone does not redirect the installation audit. Use installed executables or Node entry points, avoiding shell shims. CodeBuddy setup also needs its CLI on PATH.

```sh
npm run build:cli
node scripts/verify-agent-guidance.mjs
node scripts/verify-automatic-memory.mjs
npm run test:clients:all
node scripts/verify-native-recall.mjs gemini-cli /path/to/@google/gemini-cli/bundle/gemini.js
node scripts/verify-native-recall.mjs gemini-cli /path/to/@google/gemini-cli/bundle/gemini.js --global
node scripts/verify-native-recall.mjs claude /path/to/claude
node scripts/verify-native-recall.mjs qwen /path/to/@qwen-code/qwen-code/cli-entry.js
node scripts/verify-native-recall.mjs codebuddy /path/to/@tencent-ai/codebuddy-code/bin/codebuddy
node scripts/verify-native-recall.mjs workbuddy-contract /path/to/@tencent-ai/codebuddy-code/bin/codebuddy
```

The guidance test checks dry-run, install and reinstall in separate homes. The transport test launches the built server using generated arguments and checks cross-process search, lookup and update on one shared checkout. Neither test authenticates a desktop client.

For a signed-in desktop check, use a disposable folder in the existing profile. A fresh desktop profile has separate local history and model preferences. Check the active profile before troubleshooting. Use a separate test account if a clean profile is required. Verify the returned record across two tasks and confirm Skills and hooks independently.

See [Gemini CLI Skills](https://geminicli.com/docs/cli/skills/), [WorkBuddy project configuration](https://www.workbuddy.cn/docs/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Project), [Cursor CLI](https://prod.cursor.com/changelog/cli-jan-16-2026) and [Devin configuration precedence](https://docs.devin.ai/cli/reference/configuration/global-vs-local).
