import type { AgentMessage } from "@memorix/agent-core";
import type { ImageContent, TextContent } from "@memorix/ai";
import type {
	BeforeAgentStartEvent,
	ExtensionContext,
	MessageEndEvent,
	SessionBeforeCompactEvent,
	SessionCompactEvent,
	SessionShutdownEvent,
	SessionStartEvent,
	UserBashEvent,
	ToolResultEvent,
} from "../core/extensions/types.ts";
import { importFromMemorix } from "../core/memorix-resolve.ts";

type NativeHookEvent =
	| "session_start"
	| "session_before_compact"
	| "session_compact"
	| "session_shutdown"
	| "user_prompt"
	| "post_edit"
	| "post_command"
	| "post_tool"
	| "pre_compact"
	| "post_compact"
	| "session_end"
	| "post_response";

interface NativeHookInput {
	event: NativeHookEvent;
	agent: "memcode";
	timestamp: string;
	sessionId: string;
	cwd: string;
	compaction?: { sourceKey: string; summary: string; tokensBefore: number; firstKeptEntryId: string };
	userPrompt?: string;
	aiResponse?: string;
	command?: string;
	commandOutput?: string;
	filePath?: string;
	toolName?: string;
	toolInput?: Record<string, unknown>;
	toolResult?: string;
	raw: Record<string, unknown>;
}

interface HookObservation {
	entityName: string;
	type: string;
	title: string;
	narrative: string;
	facts?: string[];
	concepts?: string[];
	filesModified?: string[];
}

interface HookOutput {
	continue: boolean;
	systemMessage?: string;
}

type ProcessHook = (input: NativeHookInput) => Promise<{ observation: HookObservation | null; output: HookOutput }>;
type StoreHookObservation = (
	observation: HookObservation,
	metadata: { cwd: string; sessionId: string },
) => Promise<void>;

interface LoggerLike {
	error(message?: unknown, ...optionalParams: unknown[]): void;
}

export interface MemorixHookBridgeOptions {
	processHook?: ProcessHook;
	storeObservation?: StoreHookObservation;
	logger?: LoggerLike;
}

export interface MemorixHookBridgeStatus {
	active: boolean;
	createdAt: string;
	lastEventAt?: string;
	sessionId?: string;
	cwd?: string;
	lastError?: string;
	lastStoredObservation?: {
		title: string;
		type: string;
		entityName: string;
		at: string;
	};
	counts: Partial<Record<NativeHookEvent | "user_bash", number>>;
	recentEvents: Array<{
		event: NativeHookEvent | "user_bash";
		at: string;
		detail: string;
		stored?: boolean;
		skipped?: string;
	}>;
}

export interface MemorixHookBridge {
	captureSessionStart(event: SessionStartEvent, ctx: ExtensionContext): Promise<void>;
	captureSessionBeforeCompact(event: SessionBeforeCompactEvent, ctx: ExtensionContext): Promise<void>;
	captureSessionCompact(event: SessionCompactEvent, ctx: ExtensionContext): Promise<void>;
	captureSessionShutdown(event: SessionShutdownEvent, ctx: ExtensionContext): Promise<void>;
	captureUserBash(event: UserBashEvent, ctx: ExtensionContext): Promise<void>;
	captureUserPrompt(event: BeforeAgentStartEvent, ctx: ExtensionContext): Promise<void>;
	captureToolResult(event: ToolResultEvent, ctx: ExtensionContext): Promise<void>;
	captureAssistantMessage(event: MessageEndEvent, ctx: ExtensionContext): Promise<void>;
	getStatus(): MemorixHookBridgeStatus;
}

export function getMemorixHookBridgeStatus(): MemorixHookBridgeStatus {
	return { active: false, createdAt: new Date().toISOString(), counts: {}, recentEvents: [] };
}

function getSessionId(ctx: ExtensionContext): string {
	try {
		return ctx.sessionManager.getSessionId();
	} catch {
		return "memcode-session";
	}
}

function createBaseInput(event: NativeHookEvent, ctx: ExtensionContext, raw: Record<string, unknown>): NativeHookInput {
	return {
		event,
		agent: "memcode",
		timestamp: new Date().toISOString(),
		sessionId: getSessionId(ctx),
		cwd: ctx.cwd,
		raw,
	};
}

function extractTextContent(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";

	const parts: string[] = [];
	for (const block of content) {
		if (
			block &&
			typeof block === "object" &&
			(block as { type?: unknown }).type === "text" &&
			typeof (block as { text?: unknown }).text === "string"
		) {
			parts.push((block as { text: string }).text);
		}
	}
	return parts.join("\n").trim();
}

function extractAssistantText(message: AgentMessage): string {
	if (message.role !== "assistant") return "";
	return extractTextContent(message.content);
}

function stringifyToolResult(content: (TextContent | ImageContent)[]): string {
	return extractTextContent(content);
}

function extractCommand(toolName: string, input: Record<string, unknown>): string | undefined {
	if (toolName !== "bash") return undefined;
	const command = input.command;
	return typeof command === "string" ? command : undefined;
}

function shouldSkipTool(toolName: string): boolean {
	return toolName.toLowerCase().startsWith("memorix_");
}

async function defaultProcessHook(input: NativeHookInput): Promise<{ observation: HookObservation | null; output: HookOutput }> {
	if (input.event === "pre_compact" || input.event === "post_compact") {
		const { captureCompactionCheckpoint } = await importFromMemorix("memory/compaction.js");
		if (input.compaction) {
			const { sanitizeCredentials } = await importFromMemorix("memory/secret-filter.js");
			input.compaction.summary = sanitizeCredentials(input.compaction.summary).slice(0, 4000);
		}
		await captureCompactionCheckpoint(input);
		return { observation: null, output: { continue: true } };
	}
	const { handleHookEvent } = await importFromMemorix("hooks/handler.js");
	return handleHookEvent(input);
}

async function defaultStoreObservation(
	observation: HookObservation,
	metadata: { cwd: string; sessionId: string },
): Promise<void> {
	const { detectProject } = await importFromMemorix("project/detector.js");
	const { getProjectDataDir } = await importFromMemorix("store/persistence.js");
	const { initAliasRegistry, registerAlias } = await importFromMemorix("project/aliases.js");
	const { initObservationStore } = await importFromMemorix("store/obs-store.js");
	const { initMiniSkillStore } = await importFromMemorix("store/mini-skill-store.js");
	const { initSessionStore } = await importFromMemorix("store/session-store.js");
	const { initObservations, storeObservation } = await importFromMemorix("memory/observations.js");

	const rawProject = detectProject(metadata.cwd || process.cwd());
	if (!rawProject) {
		throw new Error("No .git found for native hook storage");
	}

	const dataDir = await getProjectDataDir(rawProject.id);
	initAliasRegistry(dataDir);
	const projectId = await registerAlias(rawProject);
	await initObservationStore(dataDir);
	await initMiniSkillStore(dataDir);
	await initSessionStore(dataDir);
	await initObservations(dataDir);
	await storeObservation({
		...observation,
		projectId,
		sessionId: metadata.sessionId,
		sourceDetail: "hook",
	});
}

export function createMemorixHookBridge(options: MemorixHookBridgeOptions = {}): MemorixHookBridge {
	const processHook = options.processHook ?? defaultProcessHook;
	const storeObservation = options.storeObservation ?? defaultStoreObservation;
	const logger = options.logger ?? console;
	let status = getMemorixHookBridgeStatus();
	let tail = Promise.resolve();
	let queued = 0;

	function record(ctx: ExtensionContext, event: NativeHookEvent, detail: string) {
		const sessionId = getSessionId(ctx);
		if (status.cwd !== ctx.cwd || status.sessionId !== sessionId) {
			status = { ...getMemorixHookBridgeStatus(), active: true, cwd: ctx.cwd, sessionId };
		}
		const at = new Date().toISOString();
		status.lastEventAt = at;
		const item: MemorixHookBridgeStatus["recentEvents"][number] = { event, at, detail };
		status.recentEvents.unshift(item);
		status.recentEvents.length = Math.min(status.recentEvents.length, 8);
		status.counts[event] = (status.counts[event] ?? 0) + 1;
		return item;
	}

	// FIFO per extension. Do not retain a transcript in the diagnostic ring.
	function capture(ctx: ExtensionContext, input: NativeHookInput): Promise<void> {
		const item = record(ctx, input.event, input.toolName ?? input.event);
		const owner = status;
		if (queued >= 32 && !input.event.endsWith("_compact")) {
			item.skipped = "queue full";
			return Promise.resolve();
		}
		queued++;
		tail = tail.then(async () => {
			try {
				const { observation } = await processHook(input);
				if (!observation) return;
				await storeObservation(observation, { cwd: input.cwd, sessionId: input.sessionId });
				owner.lastStoredObservation = {
					title: observation.title, type: observation.type,
					entityName: observation.entityName, at: new Date().toISOString(),
				};
				item.stored = true;
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				owner.lastError = message;
				item.skipped = "error";
				logger.error("[memcode] native hook failed:", message);
			} finally {
				queued--;
			}
		});
		return tail;
	}

	return {
		async captureSessionStart(event, ctx) {
			status = getMemorixHookBridgeStatus();
			record(ctx, "session_start", event.reason);
		},

		async captureSessionBeforeCompact(event, ctx) {
			if (!event.signal?.aborted) await capture(ctx, createBaseInput("pre_compact", ctx, { type: event.type }));
		},

		async captureSessionCompact(event, ctx) {
			const { id, summary, tokensBefore, firstKeptEntryId } = event.compactionEntry;
			await capture(ctx, {
				...createBaseInput("post_compact", ctx, { type: event.type }),
				compaction: { sourceKey: id, summary, tokensBefore, firstKeptEntryId },
			});
		},

		async captureSessionShutdown(event, ctx) {
			const item = record(ctx, "session_shutdown", event.reason);
			status.active = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([tail, new Promise<void>(resolve => {
					timer = setTimeout(() => { item.skipped = "drain timeout"; resolve(); }, 1500);
				})]);
			} finally {
				clearTimeout(timer);
			}
		},

		async captureUserBash(event, ctx) {
			const command = event.command.trim();
			if (!command || event.excludeFromContext) return;
			await capture(ctx, {
				...createBaseInput("post_command", ctx, {
					type: event.type,
					command,
					excludeFromContext: event.excludeFromContext,
				}),
				command,
			});
		},

		async captureUserPrompt(event, ctx) {
			const prompt = event.prompt.trim();
			if (!prompt) return;
			await capture(ctx, {
				...createBaseInput("user_prompt", ctx, {
					type: event.type,
					prompt: event.prompt,
				}),
				userPrompt: prompt,
			});
		},

		async captureToolResult(event, ctx) {
			if (shouldSkipTool(event.toolName)) return;
			const toolResult = stringifyToolResult(event.content);
			const command = extractCommand(event.toolName, event.input);
			await capture(ctx, {
				...createBaseInput("post_tool", ctx, {
					type: event.type,
					toolName: event.toolName,
					toolCallId: event.toolCallId,
					isError: event.isError,
				}),
				toolName: event.toolName,
				toolInput: event.input,
				...((event.toolName === "edit" || event.toolName === "write") && typeof event.input.path === "string"
					? { filePath: event.input.path } : {}),
				toolResult,
				command,
			});
		},

		async captureAssistantMessage(event, ctx) {
			if (event.message.role === "assistant" && ["error", "aborted", "length", "toolUse"].includes(event.message.stopReason)) return;
			const aiResponse = extractAssistantText(event.message);
			if (!aiResponse) return;
			await capture(ctx, {
				...createBaseInput("post_response", ctx, {
					type: event.type,
					role: event.message.role,
				}),
				aiResponse,
			});
		},

		getStatus() {
			return { ...status, counts: { ...status.counts }, recentEvents: status.recentEvents.map(item => ({ ...item })) };
		},
	};
}
