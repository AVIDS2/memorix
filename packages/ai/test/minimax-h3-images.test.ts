import { Readable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { getImageModel } from "../src/image-models.ts";
import { generateImages } from "../src/images.ts";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("node:https", async importOriginal => ({ ...await importOriginal<typeof import("node:https")>(), request }));

const prompt = { input: [{ type: "text" as const, text: "A blue sailboat" }] };
const png = "iVBORw0KGgo=";

function respond(status: number, body: unknown) {
	const end = vi.fn();
	request.mockImplementation((_url, _options, callback) => ({
		on: vi.fn(),
		end: (data: string) => {
			end(JSON.parse(data));
			callback(Object.assign(Readable.from([JSON.stringify(body)]), { statusCode: status, rawHeaders: [] }));
		},
	}));
	return end;
}

afterEach(() => {
	vi.resetAllMocks();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it.each([
	["minimax", "MiniMax-H3-Image", "https://api.minimax.io/v1/images/generations"],
	["minimax-cn", "MiniMax-H3-Image-Highspeed", "https://api.minimaxi.com/v1/images/generations"],
] as const)("submits a single H3 request through %s and retains partial output", async (provider, id, url) => {
	const deadline = vi.spyOn(AbortSignal, "timeout");
	const end = respond(200, { request_id: "h3-result", data: [
		{ b64_json: png, size: "1024x1024" },
		{ error: { code: "1027", message: "image withheld" } },
	] });
	const onResponse = vi.fn();
	const model = getImageModel(provider, id);
	expect(model.input).toEqual(["text"]);
	const result = await generateImages(model, prompt, {
		apiKey: "test-key", responseFormat: "base64", width: 1024, height: 1024, n: 2, promptOptimizer: false, onResponse,
	});
	expect(end).toHaveBeenCalledWith({ model: id, prompt: "A blue sailboat", size: "1024x1024", n: 2,
		disable_prompt_enhanced: true, response_format: "b64_json" });
	expect(request).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({
		method: "POST", headers: expect.objectContaining({ authorization: "Bearer test-key" }),
	}), expect.any(Function));
	expect(deadline).toHaveBeenCalledWith(600_000);
	expect(onResponse).toHaveBeenCalledOnce();
	expect(result).toMatchObject({ responseId: "h3-result", stopReason: "stop", output: [
		{ type: "image", mimeType: "image/png", data: png }, { type: "text", text: "Image 2: image withheld" },
	] });
});

it("downloads URL output without forwarding generation credentials", async () => {
	respond(200, { data: [{ url: "https://images.example.test/image" }] });
	const download = vi.fn().mockResolvedValue(new Response(Buffer.from(png, "base64")));
	vi.stubGlobal("fetch", download);
	const result = await generateImages(getImageModel("minimax", "MiniMax-H3-Image"), prompt, { apiKey: "test-key" });
	expect(result.output).toEqual([{ type: "image", mimeType: "image/png", data: png }]);
	expect(download).toHaveBeenCalledExactlyOnceWith(new URL("https://images.example.test/image"),
		expect.objectContaining({ redirect: "error" }));
	expect(download.mock.calls[0][1].headers).toBeUndefined();
});

it.each([307, 402, 422, 429, 500])("surfaces HTTP %i without retrying", async status => {
	respond(status, { error: { message: "request failed", http_code: String(status) } });
	const result = await generateImages(getImageModel("minimax", "MiniMax-H3-Image"), prompt,
		{ apiKey: "test-key", maxRetries: 3 });
	expect(result).toMatchObject({ stopReason: "error", errorMessage: "request failed" });
	expect(request).toHaveBeenCalledOnce();
});

it("rejects reference images, seeds and short deadlines before sending a generation", async () => {
	const model = getImageModel("minimax", "MiniMax-H3-Image");
	const withImage = { input: [...prompt.input, { type: "image" as const, data: png, mimeType: "image/png" }] };
	for (const [context, options] of [[withImage, {}], [prompt, { seed: 1 }], [prompt, { timeoutMs: 90000 }]] as const) {
		const result = await generateImages(model, context, { apiKey: "test-key", ...options });
		expect(result.stopReason).toBe("error");
	}
	expect(request).not.toHaveBeenCalled();
});
