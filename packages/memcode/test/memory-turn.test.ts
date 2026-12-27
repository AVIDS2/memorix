import { expect, test, vi } from "vitest";
const { recall, resolve } = vi.hoisted(() => ({
	recall: vi.fn(), resolve: vi.fn(async () => ({rootPath:"/A",canonicalId:"A",dataDir:"/data"}))
}));
vi.mock("../src/memory/memory-prefetch.ts", async importOriginal => ({ ...(await importOriginal<typeof import("../src/memory/memory-prefetch.ts")>()), recallMemory: recall }));
vi.mock("../src/memory/memorix-runtime-context.ts", () => ({resolveMemorixProjectContext: resolve}));
import { createTurnMemory } from "../src/memory/memory-injection.ts";

const ctx = (id: string) => ({cwd: "/A", sessionManager: {getSessionId: () => id}} as any);
const packet = {text:"decision", refs:["obs:7@A"], revalidate() { return this; }};
const messages = [{role:"user", content:"fix login", timestamp:0},
	{role:"assistant", content:[]}, {role:"toolResult", content:[]}] as any;

test("one search serves tool iterations without changing history or another session", async () => {
	const turn = createTurnMemory();
	recall.mockResolvedValueOnce(packet);
	await turn.prepare("fix login", ctx("1"));
	expect(turn.refs(ctx("1"))).toEqual([]);
	const result = turn.context(messages,ctx("1"))!;
	expect(JSON.stringify(result)).toContain("decision");
	expect(result.messages.slice(1)).toEqual(messages.slice(1));
	expect(messages[0].content).toBe("fix login");
	expect(turn.context(result.messages,ctx("1"))).toBeUndefined();
	expect(turn.context(messages,ctx("1"))).toEqual(result);
	expect(turn.refs(ctx("1"))).toEqual(packet.refs);
	expect(turn.context(messages,ctx("2"))).toBeUndefined();
	expect(turn.refs(ctx("2"))).toEqual([]);
	expect(recall).toHaveBeenCalledTimes(1);
	turn.finish();
	expect(turn.context(messages,ctx("1"))).toBeUndefined();
	expect(turn.refs(ctx("1"))).toEqual(packet.refs);
	await turn.prepare("hello",ctx("1"));
	expect(turn.refs(ctx("1"))).toEqual([]);
	expect(turn.context(messages,ctx("1"))).toBeUndefined();
});

test("timeout and an intervening reset both discard late completions", async () => {
	vi.useFakeTimers();
	try {
		for (const timeout of [true,false]) {
			const turn = createTurnMemory();
			let finish!: (p: typeof packet) => void;
			recall.mockReturnValueOnce(new Promise(r => { finish = r; }));
			const job = turn.prepare("fix login",ctx("1"));
			await vi.advanceTimersByTimeAsync(1);
			if (timeout) await vi.advanceTimersByTimeAsync(300);
			else turn.reset();
			await job;
			finish(packet);
			await Promise.resolve();
			expect(turn.context(messages,ctx("1"))).toBeUndefined();
		}
	} finally { vi.useRealTimers(); }
});

test("a cold notebook read can finish after 300ms but cannot block past one second", async () => {
	vi.useFakeTimers();
	try {
		const turn = createTurnMemory();
		const local = { ...packet, local: true };
		recall.mockImplementationOnce(async () => new Promise(r => setTimeout(() => r(local), 450)));
		const ready = turn.prepare("Where do Orion exports go?", ctx("1"));
		await vi.advanceTimersByTimeAsync(451);
		expect(await ready).toBe(true);
		expect(recall.mock.lastCall?.[2]).toMatchObject({ localOnly: true });
		recall.mockImplementationOnce(async () => new Promise(r => setTimeout(() => r(local), 1100)));
		const slow = turn.prepare("Where do Orion exports go?", ctx("1"));
		await vi.advanceTimersByTimeAsync(1101);
		expect(await slow).toBeUndefined();
		expect(turn.context(messages, ctx("1"))).toBeUndefined();
	} finally { vi.useRealTimers(); }
});

test("no unscoped fallback when binding fails", async () => {
	resolve.mockRejectedValueOnce(Error("missing binding"));
	recall.mockClear();
	const turn = createTurnMemory();
	await turn.prepare("fix login",ctx("1"));
	expect(recall).not.toHaveBeenCalled();
});

test("a failed first delivery check sends no evidence or receipt", async () => {
	const turn = createTurnMemory();
	recall.mockResolvedValueOnce({...packet, revalidate() { throw Error("closed store"); }});
	await turn.prepare("fix login",ctx("1"));
	expect(turn.context(messages,ctx("1"))).toBeUndefined();
	expect(turn.refs(ctx("1"))).toEqual([]);
});

test("a second pass on the same model copy replaces or removes the old prefix", async () => {
	const turn = createTurnMemory();
	const next = { text: "kept", refs: ["obs:8@A"], revalidate: () => undefined };
	const first = vi.fn().mockReturnValueOnce({...packet, revalidate: () => next});
	recall.mockResolvedValueOnce({...packet, revalidate: first});
	await turn.prepare("fix login",ctx("1"));
	const initial = turn.context(messages,ctx("1"))!;
	const reduced = turn.context(initial.messages,ctx("1"))!;
	expect(JSON.stringify(reduced.messages)).not.toContain("decision");
	expect(JSON.stringify(reduced.messages)).toContain("kept");
	expect(turn.refs(ctx("1"))).toEqual(next.refs);
	const clear = turn.context(reduced.messages,ctx("1"))!;
	expect(clear.messages[0]).toMatchObject({content: [{type:"text", text:"fix login"}]});
	expect(clear.messages.slice(1)).toEqual(messages.slice(1));
	expect(turn.refs(ctx("1"))).toEqual([]);
	expect(messages[0].content).toBe("fix login");
});
