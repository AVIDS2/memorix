// Read only the pinned local Pi catalog. Keep the fork's existing entries and
// provider defaults, and import chat models on transports it already implements.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { MODELS } from "../src/models.generated.ts";

const dist = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai")));
const version = JSON.parse(readFileSync(join(dist, "../package.json"), "utf8")).version;
const pin = JSON.parse(readFileSync(new URL("../../memcode/pi-upstream.json", import.meta.url))).upstream;
if (version !== pin.reviewedVersion) throw new Error("Pi AI and the audited source pin differ");

const transports = {
	openai: "openai-responses",
	"openai-codex": "openai-codex-responses",
	anthropic: "anthropic-messages",
	google: "google-generative-ai",
	deepseek: "openai-completions",
};
const output = [
	`// Generated from Pi ${version} by scripts/sync-pi-models.mjs. See packages/PI-LICENSE.`,
	'import type { Model } from "./types.ts";',
	"export const PI_MODELS = {",
];
for (const [provider, api] of Object.entries(transports)) {
	const data = JSON.parse(readFileSync(join(dist, "providers/data", provider + ".json"), "utf8"));
	output.push(`\t"${provider}": {`);
	for (const entry of Object.values(data[api])) {
		const { type, id, name, baseUrl, input, reasoning, cost, contextWindow, maxTokens } = entry;
		if (type !== "chat" || Object.hasOwn(MODELS[provider], id)) continue;
		if (entry.provider !== provider || entry.api !== api) throw new Error("Unexpected Pi catalog entry " + id);
		if (provider === "google" && !/^gemini-[34]/.test(id)) continue;
		const { max, ...thinkingLevelMap } = entry.thinkingLevelMap ?? {};
		const model = { id, name, provider, api, baseUrl, input, reasoning, cost, contextWindow, maxTokens, thinkingLevelMap };
		if (provider === "anthropic" || provider === "deepseek") {
			const keys = ["forceAdaptiveThinking", "supportsTemperature", "supportsStore", "maxTokensField",
				"requiresReasoningContentOnAssistantMessages", "thinkingFormat", "supportsStrictMode"];
			model.compat = Object.fromEntries(Object.entries(entry.compat ?? {}).filter(([key]) => keys.includes(key)));
		}
		output.push(`\t\t"${id}": ${JSON.stringify(model)} satisfies Model<"${api}">,`);
	}
	output.push("\t},");
}
output.push("};", "");
writeFileSync(new URL("../src/pi-models.generated.ts", import.meta.url), output.join("\n"));
