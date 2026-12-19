import { beforeEach, expect, test, vi } from "vitest";
const { search, rows } = vi.hoisted(() => ({ search: vi.fn(), rows: new Map<number, any>() }));
vi.mock("../src/core/memorix-resolve.ts", () => ({
	importFromMemorix: async (name: string) => {
		switch(name) {
			case "memory/observations.js": return { initObservations: vi.fn(), prepareSearchIndex: vi.fn() };
			case "compact/engine.js": return { compactSearch: search };
			case "store/obs-store.js": return { getObservationStore: () => ({ getById: async (id: number) => rows.get(id) }) };
			case "compact/token-budget.js": return { countTextTokens: (s: string) => s.length };
			case "memory/secret-filter.js": return { redactCredentials: (s: string) => s.replace("sensitive", "[redacted]") };
			case "core/retrieval-policy.js": return { isValidAtTimestamp: (r: any) => !r.validUntil };
			default: throw Error("Unexpected graph or corpus access: " + name);
		}
	}
}));
import { recallMemory } from "../src/memory/memory-prefetch.ts";
const project = { canonicalId: "A", dataDir: "tmp", rootPath: "/workspace/A" };
function add(id: number, overrides = {}) {
	rows.set(id, {id,projectId:"A",title:"fix login "+id,status:"active",type:"decision",...overrides});
	return {id,projectId:"A"};
}
beforeEach(() => { rows.clear(); search.mockReset(); });

test("only live, authoritative eligible rows supply references", async () => {
	for (const bad of [{status:"resolved"}, {admissionState:"candidate"}, {admissionState:"ephemeral"},
		{visibility:"private"}, {projectId:"B"}, {validUntil:"2000-01-01"}, {supersededBy:9}, {valueCategory:"ephemeral"}]) {
		search.mockResolvedValueOnce({entries:[add(1,bad),add(2),add(2)]});
		const packet = await recallMemory(project,"fix login");
		expect(packet?.refs).toEqual(["obs:2@A"]);
		expect(packet?.text).toContain("fix login 2");
		expect(packet?.text).not.toContain("fix login 1");
	}
});

test("limits search and final rendering including labels", async () => {
	search.mockResolvedValue({entries:[add(1),add(2)]});
	expect(await recallMemory(project,"fix login",{maxResults:1,maxTokens:1})).toBeUndefined();
	expect(search).toHaveBeenCalledWith(expect.objectContaining({limit:1,maxTokens:1,automaticRecall:true,recallRoot:project.rootPath}));
	const one = await recallMemory(project,"fix login",{maxResults:1});
	expect(one?.refs).toEqual(["obs:1@A"]);
	expect((await recallMemory(project,"fix login",{maxTokens:one!.text.length}))?.refs).toEqual(one?.refs);
});

test("a late A search cannot supply B, another query or a resolved record", async () => {
	let release!: (v: unknown) => void;
	const slow = new Promise(r => { release=r; });
	search.mockImplementationOnce(() => slow);
	const pending = recallMemory(project,"fix login");
	await vi.waitFor(() => expect(search).toHaveBeenCalledTimes(1));
	search.mockResolvedValue({entries:[{id:1,projectId:"A"}]});
	const b = {...project,canonicalId:"B"};
	expect(await recallMemory(b,"fix login")).toBeUndefined();
	release({entries:[add(1)]});
	await pending;
	expect(await recallMemory(b,"fix login")).toBeUndefined();
	rows.clear();
	expect(await recallMemory(project,"fix login elsewhere")).toBeUndefined();
	expect(search).toHaveBeenCalledTimes(4);
});

test("redacts legacy evidence and includes useful detail when it fits", async () => {
	search.mockResolvedValue({entries:[add(1,{narrative:"Use SQLite with sensitive settings"})]});
	const packet = await recallMemory(project,"fix login");
	expect(packet?.text).toContain("Use SQLite with [redacted] settings");
	expect(packet?.text).not.toContain("sensitive");
});
