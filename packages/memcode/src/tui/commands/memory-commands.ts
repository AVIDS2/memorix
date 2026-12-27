/**
 * /memory command handlers for the memcode TUI.
 *
 * Memory subcommands include:
 *   /memory review ID — check experience, correct, verify or undo
 *   /memory stats     — memory count, bucket distribution, vector status
 *   /memory search    — search memories by query, return formatted results
 *   /memory show      — list recent memories (returns picker items)
 *   /memory diff      — show memory changes from current session
 *   /memory promote   — promote last AI response to a stored memory
 *   /memory delete ID — resolve one memory from active search
 *
 * Each handler calls the appropriate memorix core function via memoryService
 * and returns structured results (toasts, messages, picker items) for the TUI
 * to render. No React imports — this is a pure-logic module.
 */

import { projectTransfer } from "../../memory/memory-prefetch.ts";
import { memoryService } from "../../core/memorix-resolve.ts";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import { getMemorixHookBridgeStatus } from "../../memory/memorix-hook-bridge.ts";
import {
	formatMemorixRuntimeStatus,
	visibleProjectPages,
	getMemorixRuntimeContext,
	resolveMemorixProjectContext,
} from "../../memory/memorix-runtime-context.ts";

// ============================================================================
// Lazy-imported memorix core functions
// ============================================================================

async function getCompactSearch() {
	return (await memoryService("retrieval")).compactSearch;
}

async function getCompactDetail() {
	return (await memoryService("retrieval")).compactDetail;
}

async function getStoreObservation() {
	return (await memoryService("records")).storeObservation;
}

async function getResolveObservations() {
	return (await memoryService("records")).resolveObservations;
}

async function getGetVectorStatus() {
	return (await memoryService("records")).getVectorStatus;
}
// ============================================================================
// Project resolution
// ============================================================================

interface PreparedMemoryProject {
	projectId: string;
	dataDir?: string;
}

async function prepareMemoryProject(cwd: string, options: { searchIndex?: boolean } = {}): Promise<PreparedMemoryProject> {
	try {
		const project = await resolveMemorixProjectContext(cwd);
		if (project.dataDir) {
			const observationsMod = await memoryService("records");
			await observationsMod.initObservations?.(project.dataDir);
			await observationsMod.ensureFreshObservations?.({ loadCorpus: false });
			if (options.searchIndex) {
				await observationsMod.prepareSearchIndex?.();
			}
		}
		return { projectId: project.canonicalId, dataDir: project.dataDir };
	} catch {
		return { projectId: cwd };
	}
}

// ============================================================================
// Types
// ============================================================================

/** Context passed to every command handler. */
export interface MemoryCommandContext {
	inputNote?: (label: string) => Promise<string | undefined>;
	confirmNote?: (question: string) => Promise<boolean>;
	diagnostics?: import("../../memory/memorix-runtime-context.ts").MemoryDiagnostics;
	/** Current working directory (for project resolution). */
	cwd: string;
	/** Agent runtime for accessing session state and the last assistant message. */
	runtime?: AgentSessionRuntime;
	/** Upstream commands access history through the public session manager. */
	getMessages?: () => readonly unknown[];
	/** Show a transient toast notification. */
	toast: (msg: string, type?: "info" | "success" | "error") => void;
	/** Append a system/informational message to the message list. */
	addMessage: (msg: string) => void;
}

/** A picker item returned by selector-mode commands. */
export interface MemoryPickerItem {
	id: string;
	label: string;
	description: string;
}

/** The result of a memory command handler. */
export interface MemoryCommandResult {
	/** Toast notification to display (optional, handler may also call ctx.toast directly). */
	toast?: { msg: string; type: "info" | "success" | "error" };
	/** Lines to append as a system message in the message list. */
	message?: string;
	/** Picker items for selector-mode commands. */
	items?: MemoryPickerItem[];
}

/** A single memory command handler function. */
export type MemoryCommandHandler = (
	args: string,
	ctx: MemoryCommandContext,
) => Promise<MemoryCommandResult>;

// ============================================================================
// Handlers
// ============================================================================

// ── /memory stats ──────────────────────────────────────────────────────────

async function handleStats(_args: string, ctx: MemoryCommandContext): Promise<MemoryCommandResult> {
	try {
		const { projectId } = await prepareMemoryProject(ctx.cwd);
		const store = await memoryService("reader");
		const getVectorStatus = await getGetVectorStatus();
		const totalCount = await store.countAll();
		let projectCount = 0;
		let activeCount = 0;
		let hitCount = 0;
		const buckets: Record<string, number> = {};
		for await (const page of visibleProjectPages(store, projectId)) {
			projectCount += page.length;
			for (const obs of page) {
				const type = obs.type ?? "unknown";
				buckets[type] = (buckets[type] || 0) + 1;
				if ((obs.status ?? "active") !== "active") continue;
				activeCount++;
				if ((obs.accessCount ?? 0) > 0) hitCount++;
			}
		}

		// Vector embedding status
		let vectorStatus: string;
		try {
			const vs = getVectorStatus();
			const pct = vs.total > 0 ? Math.round(((vs.total - vs.missing) / vs.total) * 100) : 0;
			vectorStatus = `${vs.total - vs.missing}/${vs.total} embedded (${pct}%)`;
		} catch {
			vectorStatus = "unavailable";
		}

		// Hit rate: count of active observations with accessCount > 0
		const hitRate = activeCount > 0 ? Math.round((hitCount / activeCount) * 100) : 0;

		// Format output
		const lines: string[] = [];
		lines.push(`Memory Stats (${totalCount} total, ${projectCount} this project)`);
		lines.push("");

		// Buckets
		const bucketEntries = Object.entries(buckets).sort((a, b) => b[1] - a[1]);
		if (bucketEntries.length > 0) {
			lines.push("Type distribution:");
			for (const [type, count] of bucketEntries) {
				lines.push(`  ${type}: ${count}`);
			}
		} else {
			lines.push("No memories stored for this project yet.");
		}

		lines.push("");
		lines.push(`Vector embeddings: ${vectorStatus}`);
		lines.push(`Active hit rate: ${hitRate}%`);

		ctx.addMessage(lines.join("\n"));
		return {};
	} catch (err) {
		const msg = `Stats failed: ${err instanceof Error ? err.message : String(err)}`;
		return { toast: { msg, type: "error" } };
	}
}

// ── /memory search <query> ─────────────────────────────────────────────────

async function handleSearch(args: string, ctx: MemoryCommandContext): Promise<MemoryCommandResult> {
	const query = args.trim();
	if (!query) {
		return { toast: { msg: "Usage: /memory search <query>", type: "error" } };
	}

	try {
		const { projectId } = await prepareMemoryProject(ctx.cwd, { searchIndex: true });
		const compactSearch = await getCompactSearch();
		const result = await compactSearch({ query, projectId, limit: 20 });

		if (result.entries.length === 0) {
			return { message: `No memories found for "${query}".` };
		}

		ctx.addMessage(result.entries.map((entry: { id: number; title: string; type: string; ref?: string }) =>
			(entry.ref ?? "#" + entry.id) + "  [" + entry.type + "] " + entry.title,
		).join("\n"));
		return {
			toast: { msg: `${result.entries.length} result(s), ~${result.totalTokens} tokens`, type: "info" },
		};
	} catch (err) {
		const msg = `Search failed: ${err instanceof Error ? err.message : String(err)}`;
		return { toast: { msg, type: "error" } };
	}
}

// ── /memory show ───────────────────────────────────────────────────────────

async function handleShow(_args: string, ctx: MemoryCommandContext): Promise<MemoryCommandResult> {
	try {
		const { projectId } = await prepareMemoryProject(ctx.cwd, { searchIndex: true });
		const compactSearch = await getCompactSearch();
		// Wildcard search to get all project memories, limited to recent
		const result = await compactSearch({ query: "", projectId, limit: 30 });

		if (result.entries.length === 0) {
			return { message: "No memories stored for this project yet." };
		}

		const items: MemoryPickerItem[] = result.entries.map((entry: any) => ({
			id: String(entry.id),
			label: `[${entry.type ?? "?"}] ${entry.title ?? `#${entry.id}`}`,
			description: entry.narrative?.slice(0, 80) ?? "",
		}));

		return {
			toast: { msg: `${items.length} memory entry/entries`, type: "info" },
			items,
		};
	} catch (err) {
		const msg = `Memory list failed: ${err instanceof Error ? err.message : String(err)}`;
		return { toast: { msg, type: "error" } };
	}
}

// ── /memory diff ───────────────────────────────────────────────────────────

async function handleDiff(_args: string, ctx: MemoryCommandContext): Promise<MemoryCommandResult> {
	try {
		const { projectId } = await prepareMemoryProject(ctx.cwd, { searchIndex: true });
		const compactSearch = await getCompactSearch();

		// Search for recently modified memories using the session's timeframe.
		// Use a broad query with the project scope to surface recent entries.
		const result = await compactSearch({ query: "", projectId, limit: 10 });

		if (result.entries.length === 0) {
			return { message: "No recent memory changes detected." };
		}

		// Format as a diff-style display
		const lines: string[] = [];
		lines.push("Memory Changes (current session)");
		lines.push("=".repeat(40));
		lines.push("");

		for (const entry of result.entries) {
			const type = (entry as any).type ?? "memory";
			const title = (entry as any).title ?? `#${entry.id}`;
			const status = (entry as any).status ?? "active";
			const marker = status === "resolved" ? "~" : status === "archived" ? "-" : "+";
			lines.push(`  ${marker} [${type}] ${title} (#${entry.id})`);
		}

		lines.push("");
		lines.push(`${result.entries.length} memory/ies in current view`);

		ctx.addMessage(lines.join("\n"));
		return {};
	} catch (err) {
		const msg = `Diff failed: ${err instanceof Error ? err.message : String(err)}`;
		return { toast: { msg, type: "error" } };
	}
}

// ── /memory promote ────────────────────────────────────────────────────────

async function handlePromote(_args: string, ctx: MemoryCommandContext): Promise<MemoryCommandResult> {
	if (!ctx.runtime && !ctx.getMessages) {
		return { toast: { msg: "No runtime available for promote.", type: "error" } };
	}

	try {
		// Find the last assistant message from the session's message history
		const messages = ctx.getMessages?.() ?? ctx.runtime?.session.messages ?? [];
		let lastAssistantText = "";
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i] as any;
			if (msg.role === "assistant" && Array.isArray(msg.content)) {
				const textParts = msg.content
					.filter((c: any) => c.type === "text")
					.map((c: any) => c.text as string);
				lastAssistantText = textParts.join("").trim();
				if (lastAssistantText) break;
			}
		}
		if (!lastAssistantText) {
			return { toast: { msg: "No AI response to promote.", type: "error" } };
		}

		const { projectId } = await prepareMemoryProject(ctx.cwd);
		const storeObservation = await getStoreObservation();

		const title = lastAssistantText.slice(0, 100).replace(/\n/g, " ");
		const entityName = lastAssistantText
			.replace(/[^a-zA-Z0-9\s-_]/g, "")
			.trim()
			.split(/\s+/)
			.slice(0, 4)
			.join("-")
			.toLowerCase() || "ai-response";

		const result = await storeObservation({
			entityName,
			type: "decision",
			title,
			narrative: lastAssistantText,
			projectId,
			source: "agent",
			sourceDetail: "explicit",
		});

		const obs = result.observation;
		const action = result.upserted ? "Updated" : "Promoted";

		ctx.toast(`${action} memory #${obs.id}: "${obs.title}"`, "success");
		return {
			toast: { msg: `${action} as memory #${obs.id}`, type: "success" },
		};
	} catch (err) {
		const msg = `Promote failed: ${err instanceof Error ? err.message : String(err)}`;
		return { toast: { msg, type: "error" } };
	}
}

// Explicit user review. A tool finishing successfully says nothing about which
// of the retrieved memories was correct, so the agent loop never casts a vote.
async function handleReview(args: string, ctx: MemoryCommandContext): Promise<MemoryCommandResult> {
	const [ref, action, source, ...note] = args.trim().split(/\s+/);
	const signals = { pass: "verification-success", fail: "verification-failure", correct: "user-correction", undo: "revoke" } as const;
	const usage = "Usage: /memory review <id> [pass|fail|correct <source> [note] | undo <event-id>]";
	if (!ref || (action && (!Object.hasOwn(signals, action) || !source || source.length > 500))) {
		return { toast: { msg: usage, type: "error" } };
	}
	try {
		const { projectId, dataDir } = await prepareMemoryProject(ctx.cwd);
		if (!dataDir) throw new Error("Project memory unavailable");
		const { openFeedback, observationIdFromRef } = await memoryService("feedback");
		const id = observationIdFromRef(projectId, ref);
		if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw new Error(usage);
		const reader = await memoryService("reader");
		const obs = await reader.getById(Number(id));
		if (!obs || obs.projectId !== projectId || (obs.visibility ?? "project") !== "project") {
			throw new Error("Project memory not found");
		}
		const store = await openFeedback(dataDir);
		if (action) {
			store.record({
				projectId, candidateKind: "observation", candidateId: id, actor: "memcode",
				signal: signals[action as keyof typeof signals],
				sourceRef: action === "undo" ? "memcode:undo" : source,
				...(action === "undo" ? { targetEventId: source } : { note: note.join(" ") }),
			});
		}
		const state = store.describe(projectId, "observation", id, ctx.cwd);
		const { stage, checks, ignoredReports } = state.experience;
		const lines = [
			"Memory #" + id + " — " + stage + " | distinct checks: " + checks + " | weight: " + state.weight.toFixed(2),
		];
		if ("automaticRecallHold" in state && state.automaticRecallHold) lines.push("Recall paused: " + state.automaticRecallHold);
		if ("sourceReview" in state && typeof state.sourceReview === "string" && state.sourceReview) lines.push(state.sourceReview);
		if (ignoredReports) lines.push("Ignored repeat reports: " + ignoredReports);
		for (const event of state.audit.slice(-3)) lines.push(event.signal + " " + event.id);
		return { message: lines.join("\n") };
	} catch (err) {
		return { toast: { msg: err instanceof Error ? err.message : String(err), type: "error" } };
	}
}

// ── /memory delete ─────────────────────────────────────────────────────────

async function handleDelete(args: string, ctx: MemoryCommandContext): Promise<MemoryCommandResult> {
	const requestedId = args.trim();
	if (requestedId) {
		if (!/^\d+$/.test(requestedId)) {
			return { toast: { msg: "Usage: /memory delete <id>", type: "error" } };
		}
		return executeDelete(Number.parseInt(requestedId, 10), ctx);
	}

	try {
		const { projectId } = await prepareMemoryProject(ctx.cwd, { searchIndex: true });
		const compactSearch = await getCompactSearch();
		const result = await compactSearch({ query: "", projectId, limit: 30 });

		if (result.entries.length === 0) {
			return { message: "No memories to delete." };
		}

		const items: MemoryPickerItem[] = result.entries.map((entry: any) => ({
			id: String(entry.id),
			label: `[${entry.type ?? "?"}] ${entry.title ?? `#${entry.id}`}`,
			description: `Status: ${entry.status ?? "active"} | ${entry.narrative?.slice(0, 60) ?? ""}`,
		}));

		return {
			message: "Use `/memory delete <id>` to resolve a memory from active search:",
			items,
		};
	} catch (err) {
		const msg = `Delete list failed: ${err instanceof Error ? err.message : String(err)}`;
		return { toast: { msg, type: "error" } };
	}
}

// ── /memory hooks ─────────────────────────────────────────────────────────

async function handleHooks(_args: string, _ctx: MemoryCommandContext): Promise<MemoryCommandResult> {
	const status = _ctx.diagnostics?.hooks ?? getMemorixHookBridgeStatus();
	const counts = Object.entries(status.counts)
		.filter(([, count]) => typeof count === "number" && count > 0)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([event, count]) => `  ${event}: ${count}`);

	const lines: string[] = [];
	lines.push("Memorix Native Hooks");
	if (_ctx.diagnostics?.mode) lines.push("Memory mode: " + _ctx.diagnostics.mode);
	lines.push("");
	lines.push(`Active: ${status.active ? "yes" : "no"}`);
	lines.push(`Created: ${status.createdAt}`);
	if (status.sessionId) lines.push(`Session: ${status.sessionId}`);
	if (status.cwd) lines.push(`CWD: ${status.cwd}`);
	lines.push("");
	lines.push("Event counts:");
	if (counts.length > 0) {
		lines.push(...counts);
	} else {
		lines.push("  (no captured events yet)");
	}
	lines.push("");
	if (status.lastStoredObservation) {
		lines.push(
			`Last stored: [${status.lastStoredObservation.type}] ${status.lastStoredObservation.title} (${status.lastStoredObservation.entityName})`,
		);
	}
	if (status.lastError) {
		lines.push(`Last error: ${status.lastError}`);
	} else {
		lines.push("Last error: none");
	}
	if (status.recentEvents.length > 0) {
		lines.push("");
		lines.push("Recent events:");
		for (const event of status.recentEvents.slice(0, 5)) {
			const flags = [
				event.stored ? "stored" : null,
				event.skipped ? `skipped:${event.skipped}` : null,
			].filter((value): value is string => value !== null);
			lines.push(`  ${event.event} — ${event.detail}${flags.length > 0 ? ` (${flags.join(", ")})` : ""}`);
		}
	}

	return {
		message: lines.join("\n"),
		toast: { msg: "Native hook status ready", type: "info" },
	};
}

// ── /memory status ────────────────────────────────────────────────────────

async function handleStatus(_args: string, ctx: MemoryCommandContext): Promise<MemoryCommandResult> {
	try {
		const status = await getMemorixRuntimeContext(ctx.cwd, { mode: "full", diagnostics: ctx.diagnostics });
		return {
			message: formatMemorixRuntimeStatus(status),
			toast: { msg: "Memorix runtime status ready", type: "info" },
		};
	} catch (err) {
		const msg = `Status failed: ${err instanceof Error ? err.message : String(err)}`;
		return { toast: { msg, type: "error" } };
	}
}

// ── Execute delete (called after user confirms a picker selection) ──────────

export async function executeDelete(id: number, ctx: MemoryCommandContext): Promise<MemoryCommandResult> {
	try {
		const { projectId, dataDir } = await prepareMemoryProject(ctx.cwd, { searchIndex: true });
		const reader = await memoryService("reader");
		const observation = dataDir && await reader.getById(id);
		if (!observation || observation.projectId !== projectId || (observation.visibility ?? "project") !== "project") {
			return { toast: { msg: `Memory #${id} not found`, type: "error" } };
		}
		const resolveObservations = await getResolveObservations();
		const result = await resolveObservations([id], "resolved");

		if (result.resolved.length > 0) {
			ctx.toast(`Memory #${id} resolved`, "success");
			return { toast: { msg: `Resolved memory #${id}`, type: "success" } };
		}
		if (result.notFound.length > 0) {
			return { toast: { msg: `Memory #${id} not found`, type: "error" } };
		}
		return {};
	} catch (err) {
		const msg = `Delete failed: ${err instanceof Error ? err.message : String(err)}`;
		return { toast: { msg, type: "error" } };
	}
}

// ============================================================================
// Command registry
// ============================================================================

// UI only. The note body never enters slash history or an agent tool argument.
const handleLocal: MemoryCommandHandler = async (args, ctx) => {
	const [op, alias, extra] = (args.trim() || "list").split(/\s+/);
	const error = (msg: string) => ({ toast: { msg, type: "error" as const } });
	if (extra || (op === "list" ? alias : !alias || !["set","allow","revoke","forget","auto"].includes(op))) {
		return error("Use /memory local list, auto on|off|status or set|allow|revoke|forget <alias>. Enter the note in the dialog.");
	}
	try {
		const { dataDir, rootPath } = await resolveMemorixProjectContext(ctx.cwd);
		if (!dataDir || !rootPath) return error("Open a project before managing personal notes.");
		const { manageLocalContext } = await memoryService("localNotes");
		if (op === "auto") {
			if (alias === "on" && !await ctx.confirmNote?.("Remember personal facts from user prompts as plain text for " + rootPath + "? Agents here can receive them.")) return { message: "No changes." };
			const { enabled } = await manageLocalContext(dataDir, rootPath, op, alias);
			return { message: "Personal notebook here · " + (enabled ? "on" : "off") };
		}
		if (op === "list") {
			const rows: { alias: string; allowed: number }[] = await manageLocalContext(dataDir, rootPath, op);
			return { message: rows.map(row => row.alias + (row.allowed ? " · allowed here" : " · not shared here")).join("\n")
				|| "No personal notes. Try /memory local set lab-node" };
		}
		const note = op === "set" ? await ctx.inputNote?.(alias) : undefined;
		if (op === "set" && !note?.trim()) return { message: "No changes." };
		const question = op === "forget" ? "Forget " + alias + " in every checkout?"
			: op === "set" ? "Save or replace " + alias + " for all its authorized checkouts and allow " + rootPath + "?"
			: op + " " + alias + " for " + rootPath + "?";
		if (!await ctx.confirmNote?.(question)) return { message: "No changes." };
		await manageLocalContext(dataDir, rootPath, op, alias, note);
		return { message: "Local note · " + op + " · " + alias };
	} catch (e) {
		return error(e instanceof Error ? e.message : "Local notes unavailable.");
	}
};

export const MEMORY_COMMANDS: Record<string, MemoryCommandHandler> = {
	local: handleLocal,
	status: handleStatus,
	stats: handleStats,
	search: handleSearch,
	show: handleShow,
	diff: handleDiff,
	promote: handlePromote,
	transfer: async (args, ctx) => {
		if (!args.trim()) return { toast: { msg: "Usage: /memory transfer <task and conditions>", type: "error" } };
		try {
			const read = await projectTransfer(await resolveMemorixProjectContext(ctx.cwd));
			return { message: read(args).formatted };
		} catch (err) {
			return { toast: { msg: err instanceof Error ? err.message : String(err), type: "error" } };
		}
	},
	review: handleReview,
	delete: handleDelete,
	hooks: handleHooks,
};
