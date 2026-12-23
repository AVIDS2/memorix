import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

test("agent hosts cannot reach into the memory runtime by path", () => {
	const root = join(dirname(fileURLToPath(import.meta.url)), "../src");
	const violations = readdirSync(root, { recursive: true, encoding: "utf8" })
		.filter((file) => /\.tsx?$/.test(file))
		.filter((file) => {
			const source = readFileSync(join(root, file), "utf8");
			return /importFromMemorix|native-memory\.js|["'](?:memorix|@memorix\/runtime)\/(?:src|dist|store|memory)\/|["'](?:store|memory|hooks|compact|knowledge|project)\/[\w-]+\.js["']/.test(source);
		});
	expect(violations).toEqual([]);
});
