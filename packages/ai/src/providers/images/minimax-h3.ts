import { request } from "node:https";
import { text } from "node:stream/consumers";
import { MINIMAX_H3_IMAGE_TIMEOUT_MS } from "../../minimax-image-models.ts";
import type { MiniMaxImagesOptions } from "./minimax.ts";

export function buildH3Payload(model: string, prompt: string, options: MiniMaxImagesOptions = {}) {
	const { width, height, aspectRatio, n, seed, responseFormat, promptOptimizer } = options;
	if (seed !== undefined) throw new Error("MiniMax H3 image generation does not support seed");
	if (n !== undefined && (!Number.isSafeInteger(n) || n < 1 || n > 10)) {
		throw new Error("MiniMax H3 image count must be an integer between 1 and 10");
	}

	let size: string | undefined;
	if (width !== undefined || height !== undefined) {
		if (!width || !height || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
			|| width < 1 || height < 1 || width * height < 655360 || width * height > 20000000
			|| width > 3 * height || height > 3 * width) {
			throw new Error("MiniMax H3 requires both dimensions, 655360 to 20000000 pixels, and a ratio from 1:3 to 3:1");
		}
		if (aspectRatio !== undefined) throw new Error("MiniMax H3 accepts either explicit dimensions or an aspect ratio");
		size = `${width}x${height}`;
	}
	if (promptOptimizer === false && !size && !aspectRatio) {
		throw new Error("MiniMax H3 requires dimensions or an aspect ratio when prompt enhancement is disabled");
	}
	return {
		model, prompt,
		...(size ? { size } : {}),
		...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
		...(n === undefined ? {} : { n }),
		...(responseFormat ? { response_format: responseFormat === "base64" ? "b64_json" : responseFormat } : {}),
		...(promptOptimizer === undefined ? {} : { disable_prompt_enhanced: !promptOptimizer }),
	};
}

// Node fetch can time out waiting for headers after five minutes. A single HTTPS
// request keeps the full H3 deadline and never follows a redirect or replays the POST.
export function postH3(url: string, body: string, headers: Headers, options: MiniMaxImagesOptions):
	Promise<Pick<Response, "status" | "ok" | "headers" | "text">> {
	const timeoutMs = options.timeoutMs ?? MINIMAX_H3_IMAGE_TIMEOUT_MS;
	if (!Number.isInteger(timeoutMs) || timeoutMs < MINIMAX_H3_IMAGE_TIMEOUT_MS || timeoutMs > 2_147_483_647) {
		throw new Error("MiniMax H3 requires a timeout between 600000 and 2147483647 milliseconds");
	}
	const deadline = AbortSignal.timeout(timeoutMs);
	const signal = options.signal ? AbortSignal.any([deadline, options.signal]) : deadline;
	return new Promise((resolve, reject) => {
		const req = request(url, { method: "POST", headers: Object.fromEntries(headers), agent: false, signal }, res => {
			const responseHeaders = new Headers();
			for (let i = 0; i < res.rawHeaders.length; i += 2) responseHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
			const status = res.statusCode ?? 0;
			resolve({ status, ok: status >= 200 && status < 300, headers: responseHeaders, text: () => text(res) });
		});
		req.on("error", reject);
		req.end(body);
	});
}
