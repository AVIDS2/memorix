#!/usr/bin/env node
/**
 * CLI entry point for the refactored coding agent.
 * Uses main.ts with AgentSession and new mode modules.
 *
 * Test with: npx tsx src/cli-new.ts [args...]
 */
import { fileURLToPath } from "node:url";
import { applyAgentDirArg } from "./cli/agent-dir-arg.ts";
import { APP_NAME } from "./config.ts";
import { configureHttpDispatcher } from "./core/http-dispatcher.ts";
import { memoryService } from "./core/memorix-resolve.ts";
import { applyMemorixAgentDefaults } from "./config/memorix-config-adapter.ts";
import { type MainOptions, main } from "./main.ts";

export async function runCli(args: string[] = process.argv.slice(2)): Promise<void> {
	process.title = APP_NAME;
	process.env.MEMCODE_CODING_AGENT = "true";
	// Default embedding to "auto" so memcode uses local embeddings (fastembed/transformers)
	// when available, falling back to BM25. Users can still override via MEMORIX_EMBEDDING env var.
	process.env.MEMORIX_EMBEDDING = process.env.MEMORIX_EMBEDDING || "auto";
	process.emitWarning = (() => {}) as typeof process.emitWarning;
	const getThinkingDefault = await applyResolvedMemorixConfig();

	// Configure undici's global dispatcher before provider SDKs issue requests.
	// Runtime settings are applied once SettingsManager has loaded global/project settings.
	configureHttpDispatcher();

	if (args[0] === "--upstream") {
		throw new Error("--upstream was retired. Run memcode without this flag. Existing Pi sessions remain separate.");
	}
	const parsed = applyAgentDirArg(args);
	if (parsed.kind === "error") throw new Error(parsed.message);
	if (getThinkingDefault) await main(parsed.args, { getThinkingDefault });
	else await main(parsed.args);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	void runCli();
}

async function applyResolvedMemorixConfig(): Promise<MainOptions["getThinkingDefault"]> {
	try {
		const { getResolvedConfigForCwd } = await memoryService("defaults");
		const cwd = process.cwd();
		const config = getResolvedConfigForCwd(cwd);
		applyMemorixAgentDefaults(config);
		if (!config.agent?.thinking) return;
		return (workspace) => {
			if (workspace === cwd) return config.agent?.thinking;
			try {
				return getResolvedConfigForCwd(workspace).agent?.thinking;
			} catch {
				return undefined;
			}
		};
	} catch {
		// memcode can still run standalone; native memory config is a default layer, not a hard dependency.
	}
}
