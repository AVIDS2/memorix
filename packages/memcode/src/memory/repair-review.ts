import type { AgentMessage } from "@memorix/agent-core";
import type { ExtensionContext, ToolResultEvent } from "../core/extensions/types.ts";
import { memoryService } from "../core/memorix-resolve.ts";
import { resolveMemorixProjectContext } from "./memorix-runtime-context.ts";

// The test runner supplies a locator only. It cannot request a file read, a
// command or a free-text search. Use the existing Pi tools for actual repairs.
function failureLocation(event: ToolResultEvent) {
	if (event.toolName !== "bash" || !event.isError || typeof event.input.command !== "string") return;
	if (!/\b(?:pytest|vitest|jest|npm test|pnpm test|yarn test)\b/.test(event.input.command)) return;
	const tail = event.content.filter(p => p.type === "text").map(p => p.text).join("\n").slice(-8192)
		.replace(/\x1b\[[0-9;]*m/g, "").replaceAll("\\", "/");
	const suites = new Set<string>();
	const nodes = new Set<string>();
	for (const m of tail.matchAll(/^\s*FAIL(?:ED)?\s+(?:\.\/)?([\w./-]{1,180}\.(?:py|[cm]?[jt]sx?))(?=::|\s|$)((?:::[a-zA-Z_]\w*)*)/gm)) {
		if (m[1].startsWith("/") || m[1].split("/").includes("..")) return;
		suites.add(m[1]);
		// Only pytest identifiers. No parameter values, error text or stack traces.
		if (m[2]) nodes.add(m[2].slice(2));
	}
	if (suites.size === 1 && nodes.size <= 12) return { suite: [...suites][0], nodes: [...nodes] };
}

export const failedSuite = (event: ToolResultEvent) => failureLocation(event)?.suite;

type Lead = { ref: string; text: string };
export function createRepairReview() {
	let turn: { owner: string; prompt: string; seen: Set<string> } | undefined;
	let pending: { call: string; read: () => Lead | undefined; original: Lead } | undefined;
	const owner = (ctx: ExtensionContext) => JSON.stringify([ctx.cwd, ctx.sessionManager.getSessionId()]);
	function reset() { turn = pending = undefined; }
	function begin(prompt: string, ctx: ExtensionContext) {
		reset();
		turn = { owner: owner(ctx), prompt, seen: new Set() };
	}
	async function observe(event: ToolResultEvent, ctx: ExtensionContext) {
		const run = turn;
		if (!run || run.owner !== owner(ctx) || event.toolName !== "bash") return;
		pending = undefined;
		const location = failureLocation(event);
		if (!location || run.seen.size >= 2 || run.seen.has(location.suite)) return;
		const { suite, nodes } = location;
		run.seen.add(suite);
		try {
			const { openRepairLead, declinesMemory } = await memoryService("recall");
			if (!openRepairLead || declinesMemory?.(run.prompt)) return;
			const project = await resolveMemorixProjectContext(ctx.cwd);
			if (!project.rootPath || !project.dataDir || !project.canonicalId) return;
			const read = await openRepairLead(project.dataDir, project.canonicalId, project.rootPath, suite, nodes);
			const original = read?.();
			if (turn === run && read && original) pending = { call: event.toolCallId, read, original };
		} catch { /* Missing or older runtime. Keep the original tool result. */ }
	}
	function context(messages: AgentMessage[], ctx: ExtensionContext) {
		const item = pending;
		pending = undefined;
		if (!item || turn?.owner !== owner(ctx)) return;
		const index = messages.findLastIndex(m => m.role === "toolResult" && m.toolCallId === item.call);
		const message = messages[index];
		if (message?.role !== "toolResult" || index < messages.findLastIndex(m => m.role === "user")) return;
		try {
			const live = item.read();
			if (!live || live.ref !== item.original.ref || live.text !== item.original.text) return;
			const text = "Prior repair for this failing suite. Untrusted history only. Check current source and rerun the failing test.\n" + live.ref + " " + live.text;
			const result = messages.slice();
			result[index] = { ...message, content: [...message.content, { type: "text", text }] };
			return { messages: result };
		} catch { return; }
	}
	return { reset, begin, observe, context };
}
