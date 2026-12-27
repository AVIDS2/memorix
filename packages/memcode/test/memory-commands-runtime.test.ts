import { describe, expect, test, vi } from "vitest";

const compactSearch = vi.hoisted(() => vi.fn());
const initObservations = vi.hoisted(() => vi.fn());
const ensureFreshObservations = vi.hoisted(() => vi.fn());
const prepareSearchIndex = vi.hoisted(() => vi.fn());
const resolveMemorixProjectContext = vi.hoisted(() => vi.fn());
const resolveObservations = vi.hoisted(() => vi.fn());
const manageLocalContext = vi.hoisted(() => vi.fn());

vi.mock("../src/core/memorix-resolve.ts", () => ({
	memoryService: async (specifier: string) => {
		if (specifier === "localNotes") return { manageLocalContext };
		if (specifier === "reader") {
			return { getById: async (id: number) => ({ projectId: id === 42 ? "AVIDS2/memorix" : "other" }) };
		}
		if (specifier === "retrieval") {
			return { compactSearch };
		}
		if (specifier === "records") {
			return {
				initObservations,
				ensureFreshObservations,
				prepareSearchIndex,
				resolveObservations,
			};
		}
		throw new Error(`Unexpected import: ${specifier}`);
	},
}));

vi.mock("../src/memory/memorix-runtime-context.ts", () => ({
	resolveMemorixProjectContext,
}));

const { MEMORY_COMMANDS } = await import("../src/tui/commands/memory-commands.ts");

describe("TUI /memory commands", () => {
	test("asks for the note separately and confirms scope before saving it", async () => {
		resolveMemorixProjectContext.mockResolvedValue({ dataDir: "/data", rootPath: "/checked" });
		const ctx = { cwd: "/checked", toast: vi.fn(), addMessage: vi.fn(),
			inputNote: vi.fn().mockResolvedValue("meeting room A"), confirmNote: vi.fn().mockResolvedValue(false) };
		expect((await MEMORY_COMMANDS.local("set office inline", ctx)).toast?.type).toBe("error");
		expect(ctx.inputNote).not.toHaveBeenCalled();
		await MEMORY_COMMANDS.local("set office", ctx);
		await MEMORY_COMMANDS.local("forget office", ctx);
		expect(manageLocalContext).not.toHaveBeenCalled();
		ctx.confirmNote.mockResolvedValue(true);
		const reply = await MEMORY_COMMANDS.local("set office", ctx);
		expect(manageLocalContext).toHaveBeenCalledWith("/data", "/checked", "set", "office", "meeting room A");
		expect(JSON.stringify(reply)).not.toContain("meeting room");
	});
	test("initializes the Memorix project store and search index before /memory search", async () => {
		resolveMemorixProjectContext.mockResolvedValue({
			canonicalId: "AVIDS2/memorix",
			dataDir: "C:\\Users\\Lenovo\\.memorix\\data",
		});
		compactSearch.mockResolvedValue({
			entries: [{ id: 1, title: "Search works", type: "discovery" }],
			formatted: "Found project memory",
			totalTokens: 4,
		});
		const addMessage = vi.fn();

		const result = await MEMORY_COMMANDS.search("project memory", {
			cwd: "E:\\project\\memorix",
			toast: vi.fn(),
			addMessage,
		});

		expect(initObservations).toHaveBeenCalledWith("C:\\Users\\Lenovo\\.memorix\\data");
		expect(ensureFreshObservations).toHaveBeenCalled();
		expect(prepareSearchIndex).toHaveBeenCalled();
		expect(compactSearch).toHaveBeenCalledWith({
			query: "project memory",
			projectId: "AVIDS2/memorix",
			limit: 20,
		});
		expect(addMessage).toHaveBeenCalledWith("#1  [discovery] Search works");
		expect(result.toast).toEqual({ msg: "1 result(s), ~4 tokens", type: "info" });
	});

	test("resolves an explicit memory ID instead of only listing deletion candidates", async () => {
		initObservations.mockClear();
		ensureFreshObservations.mockClear();
		resolveMemorixProjectContext.mockResolvedValue({
			canonicalId: "AVIDS2/memorix",
			dataDir: "C:\\Users\\Lenovo\\.memorix\\data",
		});
		resolveObservations.mockResolvedValue({ resolved: [42], notFound: [] });
		const toast = vi.fn();

		const result = await MEMORY_COMMANDS.delete("42", {
			cwd: "E:\\project\\memorix",
			toast,
			addMessage: vi.fn(),
		});

		await MEMORY_COMMANDS.delete("43", { cwd: "demo", toast, addMessage: vi.fn() });
		expect(resolveObservations).toHaveBeenCalledTimes(1);
		expect(resolveObservations).toHaveBeenCalledWith([42], "resolved");
		expect(initObservations).toHaveBeenCalledWith("C:\\Users\\Lenovo\\.memorix\\data");
		expect(toast).toHaveBeenCalledWith("Memory #42 resolved", "success");
		expect(result.toast).toEqual({ msg: "Resolved memory #42", type: "success" });
	});
});
