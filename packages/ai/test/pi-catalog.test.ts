import { describe, expect, it } from "vitest";
import { calculateCost, getModel, getModels, getSupportedThinkingLevels } from "../src/models.ts";
import { PI_MODELS } from "../src/pi-models.generated.ts";
import { MODELS } from "../src/models.generated.ts";
import { streamSimpleGoogle } from "../src/providers/google.ts";

describe("native Pi chat catalog", () => {
	it("only adds models supported by the existing transports", () => {
		for (const [provider, models] of Object.entries(PI_MODELS)) {
			for (const model of Object.values(models)) {
				expect(Object.hasOwn(MODELS[provider as keyof typeof MODELS], model.id)).toBe(false);
				expect(getSupportedThinkingLevels(model)).not.toHaveLength(0);
			}
		}
		expect(getModels("minimax")[0].id).toBe("MiniMax-M3.1-Flash");
		expect(getModel("deepseek", "deepseek-flash").api).toBe("openai-completions");
		expect(getModel("anthropic", "claude-opus-5-5").compat?.forceAdaptiveThinking).toBe(true);
	});

	it("honors Pi's supported levels and long-context cost tiers including cached input", () => {
		const model = getModel("openai", "gpt-6.3-astra");
		expect(getSupportedThinkingLevels(model)).toEqual(["low", "medium", "high", "xhigh"]);
		expect(getModel("openai-codex", "gpt-6.3-astra").api).toBe("openai-codex-responses");
		const usage = {
			input: 270000, cacheRead: 2000, output: 1, cacheWrite: 0, totalTokens: 272001,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		expect(calculateCost(model, usage).input).toBeCloseTo(2.16);
		usage.cacheRead++;
		expect(calculateCost(model, usage).input).toBeCloseTo(4.32);
	});

	it.each([["gemini-4-neon", "XHIGH"], ["gemini-4-carbon", "HIGH"]] as const)(
		"builds named thinking levels for %s without a legacy token budget", async (id, expected) => {
			let payload: unknown;
			const result = await streamSimpleGoogle(getModel("google", id), { messages: [] }, {
				apiKey: "offline-test", reasoning: "xhigh",
				onPayload: request => {
					payload = request;
					throw new Error("offline payload captured");
				},
			}).result();
			expect(result.errorMessage).toContain("offline payload captured");
			expect(payload).toMatchObject({ config: { thinkingConfig: { thinkingLevel: expected } } });
			expect(payload).not.toHaveProperty("config.thinkingConfig.thinkingBudget");
		},
	);
});
