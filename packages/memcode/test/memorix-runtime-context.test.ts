import { describe, expect, test, vi } from "vitest";

const memoryService = vi.hoisted(() => vi.fn());
const hookStatus = vi.hoisted(() =>
	vi.fn(() => ({
		active: true,
		createdAt: "2026-06-12T00:00:00.000Z",
		counts: { user_prompt: 2, agent_end: 1 },
		recentEvents: [],
		lastStoredObservation: {
			entityName: "memcode-native-hooks",
			type: "decision",
			title: "Native hooks captured",
		},
		lastError: undefined,
	})),
);

vi.mock("../src/core/memorix-resolve.ts", () => ({ memoryService }));
vi.mock("../src/memory/memorix-hook-bridge.ts", () => ({ getMemorixHookBridgeStatus: hookStatus }));

const { getMemorixRuntimeContext, formatMemorixRuntimeStatus } = await import(
	"../src/memory/memorix-runtime-context.ts"
);

describe("Memorix runtime context", () => {
	test("resolves canonical project identity and shared memory status", async () => {
		memoryService.mockImplementation(async (subpath: string) => {
			if (subpath === "project") return { projectContext: async (cwd: string) => ({ cwd, detectedId: "local/memorix", canonicalId: "AVIDS2/memorix", dataDir: "E:/memorix-data", rootPath: cwd, aliases: ["AVIDS2/memorix", "local/memorix"] }) };
			if (subpath === "reader") {
				return { loadByProject: async (id: string) => [
						{ id: 1, projectId: "AVIDS2/memorix", status: "active", type: "decision", sourceDetail: "explicit", valueCategory: "core" },
						{ id: 2, projectId: "local/memorix", status: "active", type: "gotcha", sourceDetail: "hook", valueCategory: "contextual" },
						{ id: 3, projectId: "other/project", status: "active", type: "decision" },
					].filter(row => row.projectId === id) };
			}
			if (subpath === "records") {
				return {
					ensureFreshObservations: async () => false,
					initObservations: async () => undefined,

					getSearchIndexStatus: () => ({ lastSearchMode: "hybrid + LLM rerank", embeddingEnabled: true, vectorDimensions: 1024 }),
					getVectorStatus: () => ({ total: 3, missing: 1, missingIds: [2], backfillRunning: true }),
				};
			}
			if (subpath === "embedding") {
				return {
					getEmbeddingMode: () => "api",
					getEmbeddingModel: () => "text-embedding-v4",
					getEmbeddingDimensions: () => 1024,
					hasEmbeddingKey: () => true,
				};
			}
			if (subpath === "provider") return { provider: "openai", model: "deepseek-chat", baseUrl: "https://api.example.test/v1" };
			if (subpath === "retention") {
				return {
					getRetentionSummary: () => ({ active: 1, stale: 1, archiveCandidates: 0, immune: 1 }),
				};
			}
			throw new Error(`unexpected import ${subpath}`);
		});

		const context = await getMemorixRuntimeContext("E:\\my_idea_cc\\my_copilot\\memorix");

		expect(context.project.canonicalId).toBe("AVIDS2/memorix");
		expect(context.project.aliases).toEqual(["AVIDS2/memorix", "local/memorix"]);
		expect(context.memory.activeCount).toBe(2);
		expect(context.memory.bySourceDetail).toEqual({ explicit: 1, hook: 1 });
		expect(context.search.mode).toBe("hybrid + LLM rerank");
		expect(context.embedding.provider).toBe("api-text-embedding-v4");
		expect(context.llm.enabled).toBe(true);
		expect(context.hooks.active).toBe(true);

		const formatted = formatMemorixRuntimeStatus(context);
		expect(formatted).toContain("## Memorix Status");
		expect(formatted).toContain("- Project: AVIDS2/memorix");
		expect(formatted).toContain("- Memory: 2 active / 2 shared");
		expect(formatted).toContain("- Search: semantic warming (BM25/fulltext until vectors finish)");
		expect(formatted).toContain("- Embedding: api-text-embedding-v4 · 2/3 vectors · 1024d · backfill running");
		expect(formatted).toContain("- Memory LLM: openai/deepseek-chat");
		expect(formatted).toContain("- Hooks: active · user_prompt 2, agent_end 1");
	});
});
