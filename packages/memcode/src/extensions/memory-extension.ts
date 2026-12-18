/**
 * Memorix Memory Extension
 *
 * Registers:
 * - Native memory tools (search, store, detail, graph context, status)
 * - before_agent_start hook: injects relevant memories into system prompt
 * - agent_end hook: stores turn summary as observation
 *
 * All memory operations are in-process (no MCP transport).
 */

import type { ExtensionAPI, ExtensionContext } from "../core/extensions/types.ts";
import {
	memorixDetailTool,
	memorixGraphContextTool,
	memorixSearchTool,
	memorixStatusTool,
	memorixStoreTool,
} from "../tools/memory-tools.ts";
import { createMemoryInjectionHandler } from "../memory/memory-injection.ts";
import { createMemorixHookBridge } from "../memory/memorix-hook-bridge.ts";
import { getMemorixRuntimeContext, formatMemcodeFooterMemoryStatus, resolveMemorixProjectContext } from "../memory/memorix-runtime-context.ts";
import { MEMORY_COMMANDS } from "../tui/commands/memory-commands.ts";
import { MEMORIX_MEMORY_SUBCOMMANDS } from "../tui/command-registry.ts";

const MEMORIX_GUIDANCE = `Memorix guidance:
- Memorix is the native memory layer for this agent.
- Use memory when it helps the current task: prior decisions, bugs, changes, or project context.
- Skip it for greetings, small talk, identity questions, jokes, and one-off replies.
- Use memorix_graph_context for broad memory overview, memory graph, or project-memory grounding questions.
- Use memorix_status only when the user asks about Memorix itself or runtime memory state.
- When memory is relevant, search first, then detail only what you need, and store only durable learnings.
- If a memory detail call cannot find refs returned by search, do not retry the same refs in alternate formats or inspect storage with shell commands. Summarize what is already available and ask whether to run diagnostics.`;

// Each extension instance owns its status. A late read must not overwrite a
// newer session, or keep polling when no embedding worker is running.
export function createMemoryFooter() {
	let generation = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	function stop() {
		generation++;
		clearTimeout(timer);
		timer = undefined;
	}
	async function refresh(ctx: ExtensionContext) {
		if (ctx.mode !== "tui") return;
		stop();
		const current = generation;
		try {
			const status = await getMemorixRuntimeContext(ctx.cwd, { mode: "footer" });
			if (current !== generation) return;
			ctx.ui.setStatus("memorix", formatMemcodeFooterMemoryStatus(status));
			if (status.embedding.backfillRunning) {
				timer = setTimeout(() => void refresh(ctx), 1500);
				timer.unref();
			}
		} catch {
			if (current === generation) ctx.ui.setStatus("memorix", "Memory: unavailable");
		}
	}
	return { refresh, stop };
}

export default function memoryExtension(pi: ExtensionAPI): void {
	const nativeHooks = createMemorixHookBridge();

	const footer = createMemoryFooter();
	const commands = MEMORIX_MEMORY_SUBCOMMANDS.map(({ name, description }) => {
		const value = name.slice("/memory ".length);
		return { value, label: value, description };
	});
	pi.registerCommand("memory", {
		description: "Search and manage Memorix project memory",
		getArgumentCompletions: prefix => commands.filter(cmd => cmd.value.startsWith(prefix.toLowerCase())),
		handler: async (args, ctx) => {
			const [name, ...rest] = args.trim().split(/\s+/);
			if (!Object.hasOwn(MEMORY_COMMANDS, name)) {
				const help = commands.map(cmd => "/memory " + cmd.value + "  " + cmd.description);
				ctx.ui.notify(help.join("\n"), name ? "warning" : "info");
				return;
			}
			const lines: string[] = [];
			let error = false;
			const result = await MEMORY_COMMANDS[name](rest.join(" "), {
				cwd: ctx.cwd,
				getMessages: () => ctx.sessionManager.getBranch().flatMap(e => e.type === "message" ? [e.message] : []),
				addMessage: msg => lines.push(msg),
				toast: (msg, type) => { error ||= type === "error"; lines.push(msg); },
			});
			if (result.message) lines.push(result.message);
			if (!lines.length && result.items) {
				for (const item of result.items) lines.push("#" + item.id + " " + item.label + " " + item.description);
			}
			if (result.toast && !lines.includes(result.toast.msg)) lines.push(result.toast.msg);
			if (lines.length) ctx.ui.notify(lines.join("\n"), error || result.toast?.type === "error" ? "error" : "info");
			if (name !== "hooks") void footer.refresh(ctx);
		},
	});

	// Register memory tools
	pi.registerTool(memorixSearchTool);
	pi.registerTool(memorixStoreTool);
	pi.registerTool(memorixDetailTool);
	pi.registerTool(memorixGraphContextTool);
	pi.registerTool(memorixStatusTool);

	// Resolve projectId from cwd using memorix project detection
	async function getProjectId(cwd: string): Promise<string> {
		try {
			return (await resolveMemorixProjectContext(cwd)).canonicalId;
		} catch {
			return cwd;
		}
	}

	// Inject relevant memories before each LLM turn
	pi.on("session_start", (event: any, ctx: any) => {
		void nativeHooks.captureSessionStart(event, ctx);
		void footer.refresh(ctx);
	});

	pi.on("before_agent_start", async (event: any, ctx: any) => {
		void nativeHooks.captureUserPrompt(event, ctx);
		if (!pi.getActiveTools().includes("memorix_search")) return;
		const systemPrompt = event.systemPrompt.includes(MEMORIX_GUIDANCE)
			? event.systemPrompt : event.systemPrompt + "\n\n" + MEMORIX_GUIDANCE;
		try {
			const handler = createMemoryInjectionHandler(await getProjectId(ctx.cwd));
			const enriched = await handler({ ...event, systemPrompt }, ctx);
			if (enriched) return enriched;
		} catch (err) {
			console.error("[memcode] memory injection failed:", err);
		}
		return systemPrompt === event.systemPrompt ? undefined : { systemPrompt };
	});

	pi.on("session_before_compact", (event: any, ctx: any) => {
		void nativeHooks.captureSessionBeforeCompact(event, ctx);
	});

	pi.on("session_compact", (event: any, ctx: any) => {
		void nativeHooks.captureSessionCompact(event, ctx);
	});

	pi.on("session_shutdown", (event: any, ctx: any) => {
		footer.stop();
		void nativeHooks.captureSessionShutdown(event, ctx);
	});

	// Feed memcode's own lifecycle into Memorix's native hook pipeline.
	pi.on("tool_result", (event: any, ctx: any) => {
		void nativeHooks.captureToolResult(event, ctx);
	});

	pi.on("message_end", (event: any, ctx: any) => {
		void nativeHooks.captureAssistantMessage(event, ctx);
	});

	pi.on("user_bash", (event: any, ctx: any) => {
		void nativeHooks.captureUserBash(event, ctx);
	});

	pi.on("agent_end", (event: any, ctx: any) => {
		void nativeHooks.captureSessionEnd(event, ctx);
		void footer.refresh(ctx);
	});
}
