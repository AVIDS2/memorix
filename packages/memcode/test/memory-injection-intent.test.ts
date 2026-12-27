import { expect, test } from "vitest";
import { memoryQuery } from "../src/memory/memory-injection.ts";

test.each(["你好", "今天天气怎么样我想看海", "hello", "继续", "write a joke"])("abstains on %s", text => {
	expect(memoryQuery(text)).toBe("");
});
test.each(["修复登录", "请帮我优化缓存策略", "Implement cache isolation", "Fix login regression",
	"周会，我在补日历。该选哪一天？", "Redwood, which shelf did I use?",
	"how did we decide on sqlite?", "修复 TUI 输出过程中滚动串台 bug", "src/login.ts:27"])("recognizes %s", text => {
	expect(memoryQuery(text)).toBe(text);
});
test("continuation uses the nearest task on the active branch", () => {
	const message = (content: string) => ({type: "message", message: {role: "user", content}});
	const history = [message("fix the old issue"), message("修复登录"), message("继续")];
	expect(memoryQuery("继续", () => history)).toBe("修复登录");
	expect(memoryQuery("继续", () => [...history, message("hello")])).toBe("");
	expect(memoryQuery("继续", () => [message("修复登录"), {type: "branch_summary"}])).toBe("");
});
