import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { loadProjectContextFiles } from "../src/core/resource-loader.ts";

const roots: string[] = [];
function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "memcode-context-"));
	roots.push(dir);
	writeFileSync(join(dir, "AGENTS.md"), "main-only");
	return dir;
}
afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("a junction to the global instructions adds the same file only once", () => {
	const cwd = fixture();
	symlinkSync(cwd, join(cwd, "alias"), "junction");
	const files = loadProjectContextFiles({ cwd, agentDir: join(cwd, "alias", "agent") });
	expect(files.filter(f => f.content === "main-only")).toHaveLength(1);
});

test("a nested linked worktree shadows only its main checkout's matching file", () => {
	const root = fixture();
	const cwd = join(root, "branches", "topic");
	const metadata = join(root, ".git", "worktrees", "topic");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(metadata, { recursive: true });
	writeFileSync(join(metadata, "HEAD"), "ref: refs/heads/topic");
	writeFileSync(join(metadata, "commondir"), "../..");
	writeFileSync(join(cwd, ".git"), "gitdir: " + metadata);
	const options = { cwd, agentDir: join(root, "other", "agent") };
	const contents = () => loadProjectContextFiles(options).map(f => f.content);
	expect(contents()).toContain("main-only");
	writeFileSync(join(cwd, "AGENTS.md"), "branch-only");
	expect(contents()).toContain("branch-only");
	expect(contents()).not.toContain("main-only");
	expect(loadProjectContextFiles({ ...options, projectTrusted: false })).toEqual([]);
});
