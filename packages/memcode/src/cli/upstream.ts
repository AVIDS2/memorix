import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "../config.ts";
import memoryExtension from "../extensions/memory-extension.ts";
import { MEMORY_COMMANDS } from "../tui/commands/memory-commands.ts";

/** The upstream SDK owns the agent loop. Reuse the native tools and capture
 * handlers in this process, without starting a second MCP or Pi process. */
export function installNativeMemory(pi: ExtensionAPI): void {
	// The fork and SDK have different extension types. This adapter only uses
	// registerTool and the common lifecycle events covered by the bridge tests.
	memoryExtension(pi as unknown as Parameters<typeof memoryExtension>[0]);
	pi.registerCommand("memory", {
		description: "Memorix project memory (" + Object.keys(MEMORY_COMMANDS).join(", ") + ")",
		handler: async (args, ctx) => {
			const [name, ...rest] = args.trim().split(/\s+/);
			const command = name || "status";
			if (!Object.hasOwn(MEMORY_COMMANDS, command)) {
				ctx.ui.notify("Use /memory " + Object.keys(MEMORY_COMMANDS).join(" | "), "warning");
				return;
			}
			const show = (text: string) => ctx.ui.notify(text, "info");
			const result = await MEMORY_COMMANDS[command](rest.join(" "), {
				cwd: ctx.cwd,
				getMessages: () => ctx.sessionManager.getBranch().flatMap(e => e.type === "message" ? [e.message] : []),
				addMessage: show,
				toast: (msg, type) => ctx.ui.notify(msg, type === "error" ? "error" : "info"),
			});
			if (result.message) show(result.message);
			if (result.items?.length) show(result.items.map(item => `#${item.id} ${item.label}`).join("\n"));
			if (result.toast && !result.message) {
				ctx.ui.notify(result.toast.msg, result.toast.type === "error" ? "error" : "info");
			}
		},
	});
}

export async function runUpstream(args: string[]): Promise<void> {
	// The two session schemas may diverge. Share project memory, keep the SDK's
	// settings, auth and transcript writes separate from the native TUI.
	process.env.PI_CODING_AGENT_DIR = join(getAgentDir(), "upstream");
	process.env.PI_CODING_AGENT = "true";
	if (process.env.MEMCODE_OFFLINE) process.env.PI_OFFLINE = process.env.MEMCODE_OFFLINE;
	const { main } = await import("@earendil-works/pi-coding-agent");
	await main(args, { extensionFactories: [{ name: "memorix-native", factory: installNativeMemory }] });
}
