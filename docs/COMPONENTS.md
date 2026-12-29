# Component installation

The published `memorix` installation keeps the memory tools and the single Memcode fork. This checkout can also produce four local npm packages. These scoped builds are **local artifacts**. No npm registry installation of them is assumed. Choose either the compatibility bundle or the split layout in one installation prefix to avoid duplicate command names.

| Package | Provides | Requires |
|---|---|---|
| @memorix/runtime | memorix, memorix-hook, MCP, SDK and agent API v1 | Node and npm. A bare interactive launch opens the memory workbench when Memcode is absent |
| @memorix/memcode | memcode and the terminal agent for memorix memcode | Matching runtime. Both commands start the same Pi fork |
| @memorix/edge | memorix-edge, recording and inspection | Python 3.10+. pySerial for live USB. Runtime only for memory writes |
| @memorix/robot-replay | memorix-robot-replay, offline episode analysis | Python 3.11+. Optional MCAP dependencies for images. Runtime only for memory writes |

## Build and install locally

Use Node 22 or later and npm. From the repository root run the following commands. Place temporary files, caches and the output directory on a drive with sufficient room.

```sh
npm ci
npm run build
npm run pack:components -- /path/to/artifacts
npm run test:components
npm run test:installed
```

In a fresh consumer project, install only the archives needed. The example uses version 2.7.0. Substitute the local version and the real artifact directory. Where shown, run the commands from the same project so that the agent and clients can resolve the runtime.

```sh
npm install /path/to/artifacts/memorix-runtime-2.7.0.tgz
npx --no-install memorix --version
npm install /path/to/artifacts/memorix-memcode-2.7.0.tgz
npx --no-install memcode --version
npm install /path/to/artifacts/memorix-edge-2.7.0.tgz /path/to/artifacts/memorix-robot-replay-2.7.0.tgz
npx --no-install memorix-edge --help
npx --no-install memorix-robot-replay --help
```

Capture and replay also run without a runtime. Use the [edge](../clients/edge_capture/README.md) and [replay](../clients/robot_replay/README.md) examples with the installed command names. On Windows the launchers use `python`, on other systems `python3`. The edge export uses `packets.bin` and `triggers.txt` for binary frames and synchronized IDs. Existing recording databases are unchanged. Use a fresh export directory when converting an earlier run.

## Public interfaces

- Applications use `memorix/sdk` or `@memorix/runtime/sdk`. The two optional clients map the same package import to the appropriate SDK. No device SDK call is needed to read a recording.
- The Memcode extension resolves `memorix/agent` or `@memorix/runtime/agent`. Check `version === 1` before acquiring named capabilities. Project resolution, persistence setup and hook writes belong to the runtime. A missing or incompatible implementation must never trigger a search through source files.
- Run the repository build before workspace-only tests. The public declaration is generated before the agent compiles. [Architecture charter](../ARCHITECTURE_CHARTER.md) governs dependency changes.
