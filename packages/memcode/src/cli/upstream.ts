import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "../config.ts";
import memoryExtension from "../extensions/memory-extension.ts";

/** The upstream SDK owns the agent loop. Reuse the native tools and capture
 * handlers in this process, without starting a second MCP or Pi process. */
export function installNativeMemory(pi: ExtensionAPI): void {
	// The fork and SDK have different extension types. This adapter only uses
	// registerTool and the common lifecycle events covered by the bridge tests.
	memoryExtension(pi as unknown as Parameters<typeof memoryExtension>[0]);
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
