import { expect, test, vi } from "vitest";
const { open } = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("../src/core/memorix-resolve.ts", () => ({
	memoryService: async () => ({ openRepairLead: open, declinesMemory: (s: string) => s.includes("skip memory") }),
}));
vi.mock("../src/memory/memorix-runtime-context.ts", () => ({
	resolveMemorixProjectContext: async () => ({ rootPath: "/A", dataDir: "/data", canonicalId: "A" }),
}));
import { createRepairReview, failedSuite } from "../src/memory/repair-review.ts";
const ctx = (id = "1") => ({ cwd: "/A", sessionManager: { getSessionId: () => id } }) as any;
const failure = (text: string, command = "pytest") => ({
	toolName: "bash", isError: true, input: { command }, content: [{ type: "text", text }], toolCallId: "t",
}) as any;
const event = failure("FAILED tests/test_queue.py::QueueTests::test_wrap[private-value] - assertion failed");
const messages = [{ role: "user", content: "fix" }, { role: "toolResult", toolCallId: "t", content: [] }] as any;
test("extract only unambiguous relative suite paths from failed test runs", () => {
	expect(failedSuite(event)).toBe("tests/test_queue.py");
	expect(failedSuite(failure(" FAIL  src\\a.spec.ts > title", "npm test"))).toBe("src/a.spec.ts");
	for (const e of [failure("FAIL ../secret.py"), failure("FAIL /etc/a.py"), failure("FAIL a.py\nFAIL b.py"),
		failure("FAIL a.py","cat log"), { ...event, isError: false }]) expect(failedSuite(e)).toBeUndefined();
});
test("one transient reading lead, with current evidence required and no mutation", async () => {
	const review = createRepairReview();
	const live = vi.fn().mockReturnValue({ ref: "obs:7@A", text: "wraparound" });
	open.mockResolvedValue(live);
	review.begin("fix", ctx());
	await review.observe(event, ctx());
	expect(open).toHaveBeenCalledWith("/data","A","/A","tests/test_queue.py",["QueueTests::test_wrap"]);
	expect(JSON.stringify(review.context(messages,ctx()))).toContain("wraparound");
	expect(messages[1].content).toEqual([]);
	await review.observe(event, ctx());
	expect(review.context(messages,ctx())).toBeUndefined();
	expect(open).toHaveBeenCalledTimes(1);
	review.begin("fix", ctx());
	await review.observe(event, ctx());
	live.mockReturnValue(undefined);
	expect(review.context(messages,ctx())).toBeUndefined();
});
test("do not look up on opt-out or another session and cap at two different suites", async () => {
	const review = createRepairReview();
	open.mockClear();
	review.begin("skip memory", ctx());
	await review.observe(event, ctx());
	review.begin("fix", ctx());
	await review.observe(event, ctx("other"));
	expect(open).not.toHaveBeenCalled();
	for (const name of ["a","b","c"]) await review.observe(failure("FAILED "+name+".py"),ctx());
	expect(open).toHaveBeenCalledTimes(2);
});
