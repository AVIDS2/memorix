import { afterEach, describe, expect, test } from "vitest";
import { memoryService, resetMemorixModuleRootForTests } from "../src/core/memorix-resolve.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("versioned agent port", () => {
	let tempRoot: string | undefined;
	const original = process.env.MEMORIX_PACKAGE_ROOT;
	afterEach(() => {
		if (original) process.env.MEMORIX_PACKAGE_ROOT = original;
		else delete process.env.MEMORIX_PACKAGE_ROOT;
		resetMemorixModuleRootForTests();
		if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
		tempRoot = undefined;
	});

	function fixture(version: number) {
		tempRoot = mkdtempSync(join(tmpdir(), "agent-port-"));
		writeFileSync(join(tempRoot, "package.json"), JSON.stringify({
			name: "memorix", type: "module", exports: { "./agent": "./moved.js" },
		}));
		mkdirSync(join(tempRoot, "src", "memory"), { recursive: true });
		writeFileSync(join(tempRoot, "src", "memory", "observations.ts"), 'throw Error("private source loaded")');
		writeFileSync(join(tempRoot, "moved.js"), "export const version=" + version +
			"; const state={}; export const capabilities={records:async()=>state,reader:async()=>state}");
		process.env.MEMORIX_PACKAGE_ROOT = tempRoot;
	}

	test("honors public exports and shares one module graph across services", async () => {
		fixture(1);
		expect(await memoryService("records")).toBe(await memoryService("reader"));
	});
	test("rejects incompatible versions without falling through to another runtime", async () => {
		fixture(2);
		await expect(memoryService("records")).rejects.toThrow("Incompatible");
	});
	test("rejects unregistered services and private paths", async () => {
		fixture(1);
		for (const key of ["constructor", "memory/observations.js"]) {
			await expect(memoryService(key as "reader")).rejects.toThrow("Unsupported");
		}
	});
	test("loads the real compiled API from the workspace", async () => {
		delete process.env.MEMORIX_PACKAGE_ROOT;
		expect((await memoryService("retrieval")).compactSearch).toBeTypeOf("function");
		expect(await memoryService("records")).not.toHaveProperty("getAllObservations");
	});
});
