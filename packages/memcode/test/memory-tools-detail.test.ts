import { beforeEach, describe, expect, test, vi } from "vitest";

const readContinuityBrief = vi.hoisted(() => vi.fn());
const readTopicDetail = vi.hoisted(() => vi.fn());
const compactDetail = vi.hoisted(() => vi.fn());
const compactSearch = vi.hoisted(() => vi.fn());
const compactGraphContext = vi.hoisted(() => vi.fn());
const formatGraphContextPrompt = vi.hoisted(() => vi.fn());
const resolveMemorixProjectContext = vi.hoisted(() => vi.fn());
const getMemorixRuntimeContext = vi.hoisted(() => vi.fn());
const formatMemorixRuntimeStatus = vi.hoisted(() => vi.fn());
const initObservations = vi.hoisted(() => vi.fn());
const ensureFreshObservations = vi.hoisted(() => vi.fn());
const prepareSearchIndex = vi.hoisted(() => vi.fn());
const getAllObservations = vi.hoisted(() => vi.fn(() => []));

vi.mock("../src/core/memorix-resolve.ts", () => ({
	importFromMemorix: async (specifier: string) => {
		if (specifier === "knowledge/continuity-brief.js") return { readContinuityBrief };
		if (specifier === "store/obs-store.js") {
			return { getObservationStore: () => ({ loadByProject: getAllObservations }) };
		}
		if (specifier === "memory/topic-detail.js") return { readTopicDetail };
		if (specifier === "compact/engine.js") {
			return {
				compactDetail,
				compactSearch,
				normalizeMemoryBrowseQuery: (query: string) =>
					["我们有哪些记忆", "我们有那些记忆", "有哪些记忆", "有那些记忆", "所有记忆", "全部记忆", "记忆概览"].includes(query)
						? ""
						: query,
			};
		}
		if (specifier === "memory/project-graph-context.js") return { readProjectGraphContext: compactGraphContext };
		if (specifier === "memory/graph-context.js") {
			return { formatGraphContextPrompt };
		}
		if (specifier === "memory/observations.js") {
			return { initObservations, ensureFreshObservations, prepareSearchIndex, getAllObservations };
		}
		throw new Error(`Unexpected import: ${specifier}`);
	},
}));

vi.mock("../src/memory/memorix-runtime-context.ts", () => ({
	resolveMemorixProjectContext,
	formatMemorixRuntimeStatus,
	getMemorixRuntimeContext,
}));

const { memorixDetailTool, memorixSearchTool, memorixStatusTool, memorixGraphContextTool } = await import("../src/tools/memory-tools.ts");

beforeEach(() => {
	compactDetail.mockClear();
	compactSearch.mockClear();
	compactGraphContext.mockClear();
	formatGraphContextPrompt.mockClear();
	resolveMemorixProjectContext.mockClear();
	getMemorixRuntimeContext.mockClear();
	formatMemorixRuntimeStatus.mockClear();
	initObservations.mockClear();
	ensureFreshObservations.mockClear();
	prepareSearchIndex.mockClear();
	getAllObservations.mockClear();
	getAllObservations.mockReturnValue([]);
});

describe("memorix_search native tool", () => {
	test("routes broad project-memory browse requests to graph context instead of compact search", async () => {
		resolveMemorixProjectContext.mockResolvedValue({
			canonicalId: "AVIDS2/memorix", rootPath: "/checkout",
			dataDir: "C:\\Users\\Lenovo\\.memorix\\data",
		});
		compactGraphContext.mockReturnValue({
			projectId: "AVIDS2/memorix",
			query: "搜索一下我们项目的记忆",
			summary: "1 high-signal memories · 1 entity cluster(s) · 0 relation(s) · 0 risk signal(s)",
			entities: [],
			edges: [],
			memories: [{ id: 1, title: "GraphContext packet", type: "decision", entityName: "memcode-runtime", status: "active", reason: "core memory" }],
			risks: [],
			audit: { issues: { hookNoise: [], orphans: [], retentionCandidates: [] } },
		});
		formatGraphContextPrompt.mockReturnValue("## Memory Context Packet\n\n- #1 GraphContext packet");

		const result = await memorixSearchTool.execute(
			"tool-1",
			{ query: "搜索一下我们项目的记忆" },
			undefined,
			undefined,
			{ cwd: "E:\\project\\memorix" } as any,
		);

		expect(compactSearch).not.toHaveBeenCalled();
		expect(prepareSearchIndex).not.toHaveBeenCalled();
		expect(compactGraphContext).toHaveBeenCalledWith(expect.objectContaining({
			rootPath: "/checkout", dataDir: "C:\\Users\\Lenovo\\.memorix\\data",
			projectId: "AVIDS2/memorix",
			query: "搜索一下我们项目的记忆",
		}));
		expect(result.content[0]?.text).toContain("## Memory Context Packet");
		expect(result.content[0]?.text).toContain("GraphContext packet");
	});

	test("initializes the Memorix project store and search index before searching", async () => {
		resolveMemorixProjectContext.mockResolvedValue({
			canonicalId: "AVIDS2/memorix", rootPath: "/checkout",
			dataDir: "C:\\Users\\Lenovo\\.memorix\\data",
		});
		compactSearch.mockResolvedValue({
			entries: [],
			formatted: "No matches",
			totalTokens: 2,
		});

		await memorixSearchTool.execute(
			"tool-1",
			{ query: "project memory" },
			undefined,
			undefined,
			{ cwd: "E:\\project\\memorix" } as any,
		);

		expect(initObservations).toHaveBeenCalledWith("C:\\Users\\Lenovo\\.memorix\\data");
		expect(ensureFreshObservations).toHaveBeenCalled();
		expect(prepareSearchIndex).toHaveBeenCalled();
		expect(compactSearch).toHaveBeenCalledWith(expect.objectContaining({
			projectId: "AVIDS2/memorix",
			query: "project memory",
			status: "active",
		}));
	});

	test.each(["我们有哪些记忆", "我们有那些记忆", "有哪些记忆", "有那些记忆", "所有记忆", "全部记忆", "记忆概览"])(
		"routes Chinese conversational memory browse request %s to graph context",
		async (query) => {
			resolveMemorixProjectContext.mockResolvedValue({
				canonicalId: "AVIDS2/memorix", rootPath: "/checkout",
				dataDir: "C:\\Users\\Lenovo\\.memorix\\data",
			});
			compactGraphContext.mockReturnValue({
				projectId: "AVIDS2/memorix",
				query,
				summary: "1 high-signal memories · 1 entity cluster(s) · 0 relation(s) · 0 risk signal(s)",
				entities: [],
				edges: [],
				memories: [{ id: 2, title: "Memory overview", type: "decision", entityName: "memcode-runtime", status: "active", reason: "core memory" }],
				risks: [],
				audit: { issues: { hookNoise: [], orphans: [], retentionCandidates: [] } },
			});
			formatGraphContextPrompt.mockReturnValue("## Memory Context Packet\n\n- #2 Memory overview");

			const result = await memorixSearchTool.execute(
				"tool-1",
				{ query },
				undefined,
				undefined,
				{ cwd: "E:\\project\\memorix" } as any,
			);

			expect(compactSearch).not.toHaveBeenCalled();
			expect(prepareSearchIndex).not.toHaveBeenCalled();
			expect(compactGraphContext).toHaveBeenCalledWith(expect.objectContaining({
				projectId: "AVIDS2/memorix",
				query,
			}));
			expect(result.content[0]?.text).toContain("## Memory Context Packet");
		},
	);

	test("routes generic bug/problem history keyword searches to graph context", async () => {
		resolveMemorixProjectContext.mockResolvedValue({
			canonicalId: "AVIDS2/memorix", rootPath: "/checkout",
			dataDir: "C:\\Users\\Lenovo\\.memorix\\data",
		});
		compactGraphContext.mockReturnValue({
			projectId: "AVIDS2/memorix",
			query: "bug 问题 踩坑 problem solution fix",
			summary: "1 high-signal memories · 1 entity cluster(s) · 0 relation(s) · 0 risk signal(s)",
			entities: [],
			edges: [],
			memories: [{ id: 3, title: "Bug history packet", type: "problem-solution", entityName: "memcode-runtime", status: "active", reason: "bug history" }],
			risks: [],
			audit: { issues: { hookNoise: [], orphans: [], retentionCandidates: [] } },
		});
		formatGraphContextPrompt.mockReturnValue("## Memory Context Packet\n\n- #3 Bug history packet");

		const result = await memorixSearchTool.execute(
			"tool-1",
			{ query: "bug 问题 踩坑 problem solution fix" },
			undefined,
			undefined,
			{ cwd: "E:\\project\\memorix" } as any,
		);

		expect(compactSearch).not.toHaveBeenCalled();
		expect(prepareSearchIndex).not.toHaveBeenCalled();
		expect(compactGraphContext).toHaveBeenCalledWith(expect.objectContaining({
			projectId: "AVIDS2/memorix",
			query: "bug 问题 踩坑 problem solution fix",
		}));
		expect(result.content[0]?.text).toContain("Bug history packet");
	});
});

describe("memorix_detail native tool", () => {
	test("reads named settings using the project reader without search or fallback", async () => {
		resolveMemorixProjectContext.mockResolvedValue({ canonicalId: "org/repo", dataDir: "/isolated" });
		readTopicDetail.mockResolvedValueOnce({ formatted: "Scratch volume", document: { observationId: 5 } });
		const invoke = (args: any) => memorixDetailTool.execute("topic", args, undefined, undefined, { cwd: "/checkout" } as any);
		expect((await invoke({ topicKey: "env/cache" })).content[0]?.text).toBe("Scratch volume");
		expect(readTopicDetail).toHaveBeenCalledWith("org/repo", "env/cache", { projectId: "org/repo" });
		expect((await invoke({ topicKey: "env/cache", ids: [1] })).details).toMatchObject({ error: true });
		expect((await invoke({ topicKey: "env/unknown" })).details).toMatchObject({ count: 0 });
		expect(compactDetail).not.toHaveBeenCalled();
		expect(prepareSearchIndex).not.toHaveBeenCalled();
	});

	test("passes project-scoped typed refs from search results through unchanged", async () => {
		resolveMemorixProjectContext.mockResolvedValue({
			canonicalId: "AVIDS2/memorix", rootPath: "/checkout",
			dataDir: "C:\\Users\\Lenovo\\.memorix\\data",
		});
		compactDetail.mockResolvedValue({
			documents: [{ observationId: 2272, title: "Activity (discovery)" }],
			formatted: "#2272 Activity (discovery)",
			totalTokens: 12,
		});

		const result = await memorixDetailTool.execute(
			"tool-1",
			{ typedRefs: ["obs:2272@AVIDS2/memorix"] },
			undefined,
			undefined,
			{ cwd: "E:\\project\\memorix" } as any,
		);

		expect(compactDetail).toHaveBeenCalledWith(["obs:2272@AVIDS2/memorix"], { reader: { projectId: "AVIDS2/memorix" } });
		expect(result.content[0]?.text).toContain("Activity (discovery)");
	});
});

describe("memorix_graph_context native tool", () => {
	test("reads only a supplied task from the resolved root and never falls back to graph browsing", async () => {
		const project = { canonicalId: "org/repo", rootPath: "/checkout", dataDir: "/isolated" };
		const invoke = (args: { taskId?: string; conditions?: string }) =>
			memorixGraphContextTool.execute("read-task", { query: "resume", ...args }, undefined, undefined, { cwd: "/checkout/src" } as any);
		const input = { taskId: "task-01", conditions: "linux" };
		resolveMemorixProjectContext.mockResolvedValue(project);
		readContinuityBrief.mockResolvedValueOnce("bounded handoff");
		expect((await invoke(input)).content[0]).toMatchObject({ text: "bounded handoff" });
		expect(readContinuityBrief).toHaveBeenCalledWith({ ...input, root: project.rootPath,
			projectId: project.canonicalId, dataDir: project.dataDir });
		for (const args of [{ conditions: "linux" }, { taskId: " " }, { taskId: "missing" }]) {
			expect((await invoke(args)).details).toEqual({ error: true });
		}
		resolveMemorixProjectContext.mockRejectedValueOnce(Error("PRIVATE_PATH"));
		expect(JSON.stringify(await invoke(input))).not.toContain("PRIVATE_PATH");
		resolveMemorixProjectContext.mockResolvedValueOnce({ ...project, rootPath: undefined });
		expect((await invoke(input)).details).toEqual({ error: true });
		expect(readContinuityBrief).toHaveBeenCalledTimes(2);
		expect(getAllObservations).not.toHaveBeenCalled();
		expect(compactGraphContext).not.toHaveBeenCalled();
		expect(initObservations).not.toHaveBeenCalled();
	});

	test("builds a graph context packet from project memories", async () => {
		resolveMemorixProjectContext.mockResolvedValue({
			canonicalId: "AVIDS2/memorix", rootPath: "/checkout",
			dataDir: "C:\\Users\\Lenovo\\.memorix\\data",
		});
		compactGraphContext.mockReturnValue({
			projectId: "AVIDS2/memorix",
			query: "memcode memory graph",
			summary: "2 high-signal memories · 1 entity cluster(s) · 1 relation(s) · 0 risk signal(s)",
			entities: [{ name: "memcode-runtime", observationIds: [1], relatedEntityNames: [], coreCount: 1, activeCount: 1 }],
			edges: [{ from: "memcode-runtime", to: "commit:abc1234", type: "cites_commit" }],
			memories: [{ id: 1, title: "GraphContext packet", type: "decision", entityName: "memcode-runtime", status: "active", reason: "core memory" }],
			risks: [],
			audit: { issues: { hookNoise: [], orphans: [], retentionCandidates: [] } },
		});
		formatGraphContextPrompt.mockReturnValue("## Memory Context Packet\n\n- #1 GraphContext packet");

		const result = await memorixGraphContextTool.execute(
			"tool-1",
			{ query: "memcode memory graph", limit: 3 },
			undefined,
			undefined,
			{ cwd: "E:\\project\\memorix" } as any,
		);

		expect(initObservations).not.toHaveBeenCalled();
		expect(getAllObservations).not.toHaveBeenCalled();
		expect(prepareSearchIndex).not.toHaveBeenCalled();
		expect(compactGraphContext).toHaveBeenCalledWith(expect.objectContaining({
			rootPath: "/checkout", dataDir: "C:\\Users\\Lenovo\\.memorix\\data",
			projectId: "AVIDS2/memorix",
			query: "memcode memory graph",
			limit: 3,
		}));
		expect(formatGraphContextPrompt).toHaveBeenCalled();
		expect(result.content[0]?.text).toContain("## Memory Context Packet");
		expect(result.content[0]?.text).toContain("GraphContext packet");
	});
});
