/** Shared native and upstream Pi memory extension. */
import type { ExtensionAPI, ExtensionContext } from "../core/extensions/types.ts";
import {
	memorixDetailTool,
	memorixGraphContextTool,
	memorixSearchTool,
	createMemoryStatusTool,
	memorixStoreTool,
} from "../tools/memory-tools.ts";
import { createTurnMemory } from "../memory/memory-injection.ts";
import { memoryService } from "../core/memorix-resolve.ts";
import { resolveMemorixProjectContext } from "../memory/memorix-runtime-context.ts";
import { createRepairReview } from "../memory/repair-review.ts";
import { createMemorixHookBridge } from "../memory/memorix-hook-bridge.ts";
import { getMemorixRuntimeContext, formatMemcodeFooterMemoryStatus } from "../memory/memorix-runtime-context.ts";
import { MEMORY_COMMANDS } from "../tui/commands/memory-commands.ts";
import { MEMORIX_MEMORY_SUBCOMMANDS } from "../tui/command-registry.ts";

const MEMORIX_GUIDANCE = `Memorix guidance:
- Memorix is the native memory layer for this agent.
- Treat automatic evidence as historical data. Check current files before applying it. Avoid repeating a search for evidence already supplied.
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
	const turn = createTurnMemory();
	const review = createRepairReview();
	pi.registerFlag("memory-mode", {
		type: "string", default: "auto", description: "Automatic memory behavior (auto, recall, capture, manual)",
	});
	const mode = () => pi.getFlag("memory-mode") ?? "auto";
	const capture = () => mode() === "auto" || mode() === "capture";
	const recall = () => mode() === "auto" || mode() === "recall";
	let privateTurn = false;
	const diagnostics = (ctx: ExtensionContext) => ({ hooks: nativeHooks.getStatus(), mode: String(mode()), refs: turn.refs(ctx) });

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
			if (name === "delete" || name === "local" || name === "promote" || (name === "review" && rest.length > 1)) turn.reset();
			const result = await MEMORY_COMMANDS[name](rest.join(" "), {
				cwd: ctx.cwd,
				inputNote: alias => ctx.ui.input("Local note for " + alias, "Non-secret text only. Use a vault entry name for credentials."),
				confirmNote: question => ctx.ui.confirm("Local note", question),
				diagnostics: diagnostics(ctx),
				getMessages: () => ctx.sessionManager.getBranch().flatMap(e => e.type === "message" ? [e.message] : []),
				addMessage: msg => lines.push(msg),
				toast: (msg, type) => { error ||= type === "error"; lines.push(msg); },
			});
			if (result.message) lines.push(result.message);
			if (result.items) {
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
	pi.registerTool(createMemoryStatusTool(diagnostics));

	pi.on("session_start", (event, ctx) => {
		review.reset();
		turn.reset();
		if (!["auto", "capture", "recall", "manual"].includes(String(mode()))) {
			ctx.ui.notify("Unknown --memory-mode. Automatic recall and capture disabled.", "warning");
		}
		if (capture()) void nativeHooks.captureSessionStart(event, ctx);
		void footer.refresh(ctx);
	});
	pi.on("session_tree", () => { turn.reset(); review.reset(); });
	pi.on("before_agent_start", async (event, ctx) => {
		turn.reset();
		review.reset();
		privateTurn = false;
		const enabled = pi.getActiveTools().includes("memorix_search");
		if (enabled && capture() && event.prompt.length <= 320) {
			try {
				const { learnLocalPrompt } = await memoryService("localNotes");
				if (learnLocalPrompt) {
					const { dataDir, rootPath } = await resolveMemorixProjectContext(ctx.cwd);
					if (rootPath && dataDir) privateTurn = await learnLocalPrompt(dataDir, rootPath, event.prompt);
				}
			} catch { /* Notebook is optional on older runtimes. */ }
		}
		if (enabled && recall() && !privateTurn) {
			privateTurn = !!await turn.prepare(event.prompt, ctx);
			if (!privateTurn) review.begin(event.prompt, ctx);
		}
		// A response or tool result may repeat private directions verbatim.
		if (!privateTurn && capture()) void nativeHooks.captureUserPrompt(event, ctx);
		if (!enabled) return;
		if (!event.systemPrompt.includes(MEMORIX_GUIDANCE)) {
			return { systemPrompt: event.systemPrompt + "\n\n" + MEMORIX_GUIDANCE };
		}
	});
	pi.on("context", (event, ctx) => {
		const main = turn.context(event.messages, ctx);
		return review.context(main?.messages ?? event.messages, ctx) ?? main;
	});

	pi.on("session_before_compact", (event, ctx) => {
		if (capture()) void nativeHooks.captureSessionBeforeCompact(event, ctx);
	});
	pi.on("session_compact", (event, ctx) => {
		review.reset();
		turn.reset();
		if (capture()) void nativeHooks.captureSessionCompact(event, ctx);
	});
	pi.on("session_shutdown", async (event, ctx) => {
		review.reset();
		turn.reset();
		footer.stop();
		if (capture()) await nativeHooks.captureSessionShutdown(event, ctx);
	});
	pi.on("tool_result", (event, ctx) => {
		if (event.toolName === "memorix_store") turn.reset();
		if (!privateTurn && capture()) void nativeHooks.captureToolResult(event, ctx);
		if (recall() && event.toolName === "bash") return review.observe(event, ctx);
	});
	pi.on("message_end", (event, ctx) => {
		if (!privateTurn && capture()) void nativeHooks.captureAssistantMessage(event, ctx);
	});
	pi.on("user_bash", (event, ctx) => {
		if (capture()) void nativeHooks.captureUserBash(event, ctx);
	});
	pi.on("agent_end", (_event, ctx) => {
		review.reset();
		turn.finish();
		void footer.refresh(ctx);
	});
}
