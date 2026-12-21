import { describe, expect, test, vi } from "vitest";
import memoryExtension from "../src/extensions/memory-extension.ts";
import { applyAgentDirArg } from "../src/cli/agent-dir-arg.ts";
import { ENV_AGENT_DIR, getAgentDir } from "../src/config.ts";
import { resolve } from "node:path";

describe("Memcode fork integration", () => {
	test("extension exposes the native tools, memory command and capture hooks once", async () => {
		const pi = { registerFlag: vi.fn(), getFlag: vi.fn(), registerTool: vi.fn(), registerCommand: vi.fn(), on: vi.fn() };
		memoryExtension(pi as any);
		expect(pi.registerTool.mock.calls.map(([tool]) => tool.name).sort()).toEqual(
			["memorix_detail", "memorix_graph_context", "memorix_search", "memorix_status", "memorix_store"]);
		expect(pi.on.mock.calls.filter(([name]) => name === "tool_result")).toHaveLength(1);
		expect(pi.on.mock.calls.some(([name]) => name === "before_agent_start")).toBe(true);
		const [name, command] = pi.registerCommand.mock.calls[0];
		expect(name).toBe("memory");
		const notify = vi.fn();
		await command.handler("hooks", { ui: { notify }, cwd: process.cwd() });
		expect(notify.mock.calls[0][0]).toContain("Native Hooks");
	});
	test("agent-dir respects the message separator and preserves a missing argument error", () => {
		const saved = process.env[ENV_AGENT_DIR];
		try {
			expect(applyAgentDirArg(["--agent-dir", "example", "--", "--agent-dir", "text"])).toMatchObject({
				kind: "ok", args: ["--", "--agent-dir", "text"],
			});
			expect(getAgentDir()).toBe(resolve("example"));
			expect(applyAgentDirArg(["--agent-dir"]).kind).toBe("error");
		} finally {
			if (saved === undefined) delete process.env[ENV_AGENT_DIR];
			else process.env[ENV_AGENT_DIR] = saved;
		}
	});
});
