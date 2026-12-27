import type { AgentMessage } from "@memorix/agent-core";
import type { ExtensionContext } from "../core/extensions/types.ts";
import { recallMemory, requestsTransfer, type MemoryPacket } from "./memory-prefetch.ts";
import { resolveMemorixProjectContext } from "./memorix-runtime-context.ts";

const continuation = /^(?:继续(?:吧|刚才的任务)?|接着来|接着做|下一步|continue|go on|resume|keep going)[。.!！\s]*$/i;
const development = /\b(?:debug|review|build|run|fix|implement|refactor|search|memory|hook|model|config|bug|test|repair|patch|cache|regression|decided?|decision|migrate|optimi[sz]e|deploy|repo|codebase|commit|issue|PR)\b|(?:修复|修改|调试|测试|实现|配置|代码|仓库|项目|记忆|构建|优化|报错|故障|重构|缓存|部署|接口|历史决策|上次|之前的|回归|继续开发)|\b[\w./-]+\.(?:[cm]?[jt]sx?|py|rs|go|java|sql|toml|md|json|ya?ml)\b/iu;

interface HistoryEntry {
	type: string;
	message?: { role: string; content?: unknown };
}

/** Only explicit continuations consult the current branch. Never cross a summary boundary. */
export function memoryQuery(prompt: string, branch?: () => readonly HistoryEntry[]): string {
	let query = prompt.trim();
	if (continuation.test(query)) {
		const entries = branch?.() ?? [];
		query = "";
		for (let i = entries.length - 1; i >= 0 && i >= entries.length - 40; i--) {
			const entry = entries[i];
			if (entry.type === "branch_summary" || entry.type === "compaction") break;
			const message = entry.message;
			if (entry.type !== "message" || message?.role !== "user") continue;
			const content = message.content;
			const text = typeof content === "string" ? content : Array.isArray(content)
				? content.filter(part => part.type === "text").map(part => part.text).join(" ") : "";
			if (continuation.test(text.trim())) continue;
			query = text.trim();
			break;
		}
	}
	if (requestsTransfer(query)) return query.length <= 500 ? query : "";
	if (/[?？]|(?:只|请)(?:给|回答|回复|说|返回|输出)|(?:存|记|留)(?:了|下|过|着)|\b(?:saved|stored|recall|remind|give|return|reply|retrieve|look up|tell me|show me)\b/iu.test(query)) {
		return query.length <= 500 ? query : "";
	}
	if (/\b(?:ssh|connect|rsync|scp|ping|bookmark|portal|dashboard|vault|notes?|checklist|clash|proxy|where is|resume)\b|连接|连一下|连上|直连|登录|联调|上板|入口|网址|后台|笔记|备忘|会议室|路径|在哪|放哪|怎么进|怎么走|注意事项|注意什么|凭据位置|密码管理器|代理|交接|接着做/iu.test(query)) return query.length <= 500 ? query : "";
	return development.test(query) ? query.slice(0, 500) : "";
}

function scope(ctx: ExtensionContext) {
	return JSON.stringify([ctx.cwd, ctx.sessionManager.getSessionId()]);
}

export function createTurnMemory() {
	let active: AbortController | undefined;
	let current: { owner: string; packet: MemoryPacket; userTimestamp?: number } | undefined;
	let receipt: { owner: string; refs: string[] } | undefined;
	function reset() {
		active?.abort();
		active = undefined;
		current = undefined;
		receipt = undefined;
	}
	async function prepare(prompt: string, ctx: ExtensionContext) {
		reset();
		const query = memoryQuery(prompt, () => ctx.sessionManager.getBranch());
		if (!query) return;
		const owner = scope(ctx);
		const controller = new AbortController();
		active = controller;
		const { signal } = controller;
		// A cold, local notebook read includes opening the project and checking
		// the user's grant. Give it room for disk contention without extending
		// the deadline for ordinary project retrieval or waiting on a model.
		const localOnly = !development.test(query) && !requestsTransfer(query);
		const timer = setTimeout(() => controller.abort(), localOnly ? 1000 : 300);
		try {
			const packet = await Promise.race([
				resolveMemorixProjectContext(ctx.cwd).then(project =>
					project.rootPath ? recallMemory(project, query, {
						signal, localOnly,
					}) : undefined),
				new Promise<undefined>(resolve => signal.addEventListener("abort", () => resolve(undefined), { once: true })),
			]);
			if (!signal.aborted && packet && scope(ctx) === owner) {
				current = { owner, packet };
				return packet.local;
			}
		} catch {
			// Memory is optional. A failed binding must never fall back to an unscoped query.
		} finally {
			clearTimeout(timer);
			if (active === controller) active = undefined;
		}
	}
	function context(messages: AgentMessage[], ctx: ExtensionContext) {
		if (!current || current.owner !== scope(ctx)) return;
		// Pi passes a copy. Keep tool-result adjacency and the original user request intact.
		const index = messages.findLastIndex(message => message.role === "user");
		const user = messages[index];
		if (user?.role !== "user") return;
		// A steering message can arrive without another before_agent_start.
		if (current.userTimestamp !== undefined && current.userTimestamp !== user.timestamp) {
			reset();
			return;
		}
		const delivered = current.userTimestamp !== undefined;
		current.userTimestamp = user.timestamp;
		const previous = current.packet;
		let live: MemoryPacket | undefined;
		try {
			live = previous.revalidate();
		} catch {
			// If the original database cannot be checked, continue without evidence.
		}
		const content = typeof user.content === "string" ? [{ type: "text" as const, text: user.content }] : user.content;
		const prefixed = delivered && content[0]?.type === "text" && content[0].text === previous.text;
		if (live) {
			current.packet = live;
			receipt = { owner: current.owner, refs: live.refs };
			if (prefixed && live.text === previous.text) return;
		} else {
			reset();
			if (!prefixed) return;
		}
		const original = prefixed ? content.slice(1) : content;
		const result = messages.slice();
		result[index] = { ...user, content: live ? [{ type: "text", text: live.text }, ...original] : original };
		return { messages: result };
	}
	function finish() {
		// Keep only the last delivery receipt for /memory status between turns.
		active?.abort();
		current = undefined;
	}
	return { prepare, reset, finish, context, refs: (ctx: ExtensionContext) =>
		receipt && receipt.owner === scope(ctx) ? [...receipt.refs] : [] };
}
