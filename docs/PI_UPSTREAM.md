# Pi Upstream Policy (v2.0+ Thin-Wrapper Architecture)

Starting in **Memorix v2.0.0**, Memorix no longer maintains an in-tree hard fork
of Pi (`packages/{ai,agent-core,tui,memcode}`). Instead, Memorix integrates with
the official upstream [`@earendil-works/pi-coding-agent`](https://github.com/earendil-works/pi)
(`pi`) through two clean surfaces:

1. **Native Pi Plugin & MCP Setup** (`memorix setup --agent pi --global`):
   installs `plugins/pi/memorix` (extension + skills) and native MCP config
   (`~/.pi/agent/mcp.json` or `.pi/mcp.json`).
2. **Thin-Wrapper Launcher** (`memorix memcode` / `memcode`): resolves the user's
   official `pi` binary (or `MEMORIX_PI_BIN`) and passes
   `-e <memorix>/plugins/pi/memorix/extensions/memorix.js` automatically.

Because Memorix no longer forks Pi source files, users receive upstream Pi
models, TUI improvements, and bug fixes immediately via
`npm install -g @earendil-works/pi-coding-agent@latest` without waiting for a
Memorix port.

## Maintainer Responsibilities

- Keep `plugins/pi/memorix/extensions/memorix.js` and `src/workspace/mcp-adapters/pi.ts`
  compatible with upstream Pi releases.
- Keep `src/cli/memcode-bootstrap.ts` zero-coupled from any forked Pi source
  (enforced by `tests/core/no-packages-coupling.test.ts`).
