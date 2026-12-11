# Memorix - Cross-Agent Memory Rules

Memorix is an open-source cross-agent memory layer for coding agents via MCP. These rules align Gemini-family agents with `AGENTS.md`, `CLAUDE.md`, and `docs/AGENT_OPERATOR_PLAYBOOK.md`.

## Default Entry — Memory Autopilot First

For non-trivial coding work, start with **Memory Autopilot** before progress files, ad-hoc file reads, or git archaeology:

1. Call `memorix_project_context` with the user's current task (or fallback to `memorix context --task "<task>"` only if MCP is unavailable).
2. Treat its "Start here" files and cautions as the first project context to inspect.
3. Use `memorix_search` and `memorix_detail` when you need deeper history, past decisions, or specific bug fixes.

## Session Binding Is Optional

- **Memory-only work does not require `memorix_session_start` on every turn.**
- Call `memorix_session_start` when explicit session semantics are useful: handoff, long-running work, team coordination, or explicit HTTP control-plane project binding (`agent` + absolute `projectRoot`).
- `projectRoot` is a detection anchor only; Git remains the source of truth for project identity.

## During Session — Capture Important Context

Proactively call `memorix_store` (or `memorix_store_reasoning` for design rationale) when you discover something a future session should not rediscover:

- Architecture or design decisions (`decision`, `trade-off`)
- Bugs diagnosed and fixed (`problem-solution`)
- Non-obvious pitfalls or platform quirks (`gotcha`)
- Configuration, dependency, or deployment changes (`what-changed`)

Use concise titles (~5-10 words), include `filesModified` when relevant, and use `topicKey` for evolving topics. Do not store trivial greetings, simple reads, or routine shell output.

## Resolving & Handoff

- Call `memorix_resolve` when a tracked task is complete or a bug is fixed.
- When a substantial task or explicit session concludes, store a concise `session-request` summary (goal, decisions, what changed, current state, next steps).

## Authoritative Reference

Full operational and runtime semantics live in `docs/AGENT_OPERATOR_PLAYBOOK.md`. If this file conflicts with the playbook, the playbook wins.
