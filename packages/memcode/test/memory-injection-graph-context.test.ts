import { beforeEach, expect, test, vi } from "vitest";
const { transfer, search, rows } = vi.hoisted(() => ({ transfer: vi.fn(), search: vi.fn(), rows: new Map<number, any>() }));
vi.mock("../src/core/memorix-resolve.ts", () => ({
	importFromMemorix: async (name: string) => {
		switch(name) {
			case "memory/experience-transfer.js": return { prepareTransfer: () => transfer };
			case "memory/observations.js": return { initObservations: vi.fn(), prepareSearchIndex: vi.fn() };
			case "compact/engine.js": return { compactSearch: search };
			case "memory/feedback.js": return { MemoryFeedbackStore: class {
				async init() {}
				currentProjectObservation(project: string, id: string, root: string) {
					const row = rows.get(Number(id));
					return row?.held || root !== "/workspace/A" || row?.projectId !== project ? undefined : row;
				}
			} };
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

test("a correction between tool calls removes just that entry without another search", async () => {
	search.mockResolvedValueOnce({entries:[add(1), add(2), add(3)]});
	const initial = (await recallMemory(project,"fix login"))!;
	expect(initial.refs).toEqual(["obs:1@A", "obs:2@A", "obs:3@A"]);
	rows.get(1).held = true;
	rows.get(2).title = "replacement text";
	const live = initial.revalidate()!;
	expect(live.refs).toEqual(["obs:3@A"]);
	expect(live.text).not.toMatch(/fix login [12]|replacement text/);
	expect(live.text).toContain("fix login 3");
	rows.get(1).held = false;
	expect(live.revalidate()?.refs).toEqual(["obs:3@A"]);
	rows.get(3).visibility = "personal";
	expect(live.revalidate()).toBeUndefined();
	expect(search).toHaveBeenCalledTimes(1);
});

test("a selected row cannot change identity, eligibility or revision before delivery", async () => {
	for (const change of [{status:"resolved"}, {validUntil:"2025-01-01"}, {projectId:"B"},
		{revisionCount:2}, {narrative:"changed"}, {admissionState:"candidate"}, {supersededBy:99}]) {
		search.mockResolvedValueOnce({entries:[add(1)]});
		const packet = (await recallMemory(project,"fix login"))!;
		Object.assign(rows.get(1), change);
		expect(packet.revalidate()).toBeUndefined();
	}
});

test("transfer requests never fall through to raw observations or replace a withdrawn method", async () => {
	const query = "复用经验处理 Redis 超时";
	transfer.mockReturnValueOnce({ suggestions: [], formatted: "no" });
	expect(await recallMemory(project, query)).toBeUndefined();
	transfer.mockReturnValue({ suggestions: [{ refs: ["obs:1@A", "obs:2@A"] }], formatted: "method" });
	const packet = await recallMemory(project, query);
	expect(packet?.refs).toEqual(["obs:1@A", "obs:2@A"]);
	expect(packet?.revalidate()).toBe(packet);
	transfer.mockReturnValue({ suggestions: [{ refs: ["obs:3@A", "obs:4@A"] }], formatted: "another" });
	expect(packet?.revalidate()).toBeUndefined();
	expect(search).not.toHaveBeenCalled();
});
