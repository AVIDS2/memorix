import { describe, expect, test, vi } from "vitest";
import memoryExtension from "../src/extensions/memory-extension.ts";
import { MEMORY_COMMANDS } from "../src/tui/commands/memory-commands.ts";

function setup() {
	const registerCommand = vi.fn();
	memoryExtension({ registerFlag: vi.fn(), getFlag: vi.fn(), registerCommand, registerTool: vi.fn(), on: vi.fn() } as any);
	expect(registerCommand).toHaveBeenCalledTimes(1);
	const [name, command] = registerCommand.mock.calls[0];
	expect(name).toBe("memory");
	const ctx = { mode: "rpc", cwd: "project", ui: { notify: vi.fn() } };
	return { command, ctx };
}

describe("Pi /memory extension command", () => {
	test("delivers stats and their summary together so a toast cannot replace the data", async () => {
		const { command, ctx } = setup();
		const handler = vi.spyOn(MEMORY_COMMANDS, "stats").mockImplementation(async (_, context) => {
			context.addMessage("Memory Stats");
			return { toast: { msg: "stats ready", type: "info" } };
		});
		try {
			await command.handler("stats", ctx);
			expect(handler).toHaveBeenCalledWith("", expect.objectContaining({ cwd: ctx.cwd }));
			expect(ctx.ui.notify).toHaveBeenCalledWith("Memory Stats\nstats ready", "info");
		} finally { handler.mockRestore(); }
	});

	test("passes the query intact and provides subcommand completion", async () => {
		const { command, ctx } = setup();
		expect(command.getArgumentCompletions("sea")).toMatchObject([{ value: "search" }]);
		const handler = vi.spyOn(MEMORY_COMMANDS, "search").mockResolvedValue({ message: "startup card" });
		try {
			await command.handler("search startup card", ctx);
			expect(handler).toHaveBeenCalledWith("startup card", expect.any(Object));
			expect(ctx.ui.notify).toHaveBeenCalledWith("startup card", "info");
		} finally { handler.mockRestore(); }
	});
});
