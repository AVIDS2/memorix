import { getMediaConfig } from '../config/media-config.js';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { text as consumeStreamText } from 'node:stream/consumers';

import { sanitizeCredentials } from '../memory/secret-filter.js';
import { importMediaBuffer } from './asset-store.js';
import type { MediaImportResult } from './types.js';

export const MINIMAX_H3_IMAGE_MODELS = ['MiniMax-H3-Image', 'MiniMax-H3-Image-Highspeed'] as const;
export const MINIMAX_H3_IMAGE_TIMEOUT_MS = 600_000;

export function isMiniMaxH3ImageModel(id: string): boolean {
  return (MINIMAX_H3_IMAGE_MODELS as readonly string[]).includes(id);
}

export interface MiniMaxImageContent {
  type: 'image';
  data: string;
  mimeType: string;
}

const IMAGE_MODELS = ['image-01', 'image-01-live', ...MINIMAX_H3_IMAGE_MODELS] as const;
const MAX_PROMPT_LENGTH = 12_000;
const DEFAULT_IMAGE_TIMEOUT_MS = 90_000;
const MAX_GENERATED_IMAGE_BYTES = 100 * 1024 * 1024;
const MAX_STANDARD_IMAGE_COUNT = 4;

export type MiniMaxImageModel = typeof IMAGE_MODELS[number];
export type MiniMaxRegion = 'global' | 'cn';
export type MiniMaxVideoModel = 'MiniMax-H3';
export type MiniMaxVideoResolution = '2K';
export type MiniMaxVideoRatio = 'adaptive' | '16:9' | '9:16' | '1:1';

export interface MiniMaxImageGenerationInput {
  dataDir: string;
  projectId: string;
  prompt: string;
  model?: MiniMaxImageModel;
  region?: MiniMaxRegion;
  apiKey?: string;
  baseUrl?: string;
  n?: number;
  aspectRatio?: '1:1' | '16:9' | '4:3' | '3:2' | '2:3' | '3:4' | '9:16' | '21:9';
  width?: number;
  height?: number;
  seed?: number;
  promptOptimizer?: boolean;
  subjectImages?: Array<{ data: string; mimeType: string }>;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface GeneratedMiniMaxImages {
  provider: 'minimax' | 'minimax-cn';
  model: MiniMaxImageModel;
  responseId?: string;
  assets: MediaImportResult[];
  warnings?: string[];
}

export interface MiniMaxVideoGenerationRequest {
  prompt: string;
  firstFrameImageUrl?: string;
  model?: MiniMaxVideoModel;
  region?: MiniMaxRegion;
  apiKey?: string;
  baseUrl?: string;
  resolution?: MiniMaxVideoResolution;
  duration?: 5 | 10;
  ratio?: MiniMaxVideoRatio;
  timeoutMs?: number;
}

export interface MiniMaxVideoTask {
  taskId: string;
  status: 'pending' | 'succeeded' | 'failed';
  downloadUrl?: string;
  error?: string;
}

export interface MiniMaxVideoTransport {
  fetch?: typeof fetch;
}

export interface MiniMaxImageGenerator {
  (input: {
    provider: 'minimax' | 'minimax-cn';
    model: MiniMaxImageModel;
    apiKey: string;
    baseUrl?: string;
    prompt: string;
    n?: number;
    aspectRatio?: MiniMaxImageGenerationInput['aspectRatio'];
    width?: number;
    height?: number;
    seed?: number;
    promptOptimizer?: boolean;
    subjectImages?: Array<{ data: string; mimeType: string }>;
    timeoutMs: number;
  }): Promise<{ responseId?: string; output: MiniMaxImageContent[]; warnings?: string[] }>;
}

function requiredString(value: string | undefined, label: string): string {
  const result = value?.trim();
  if (!result) throw new Error(`${label} is required`);
  return result;
}

function resolveRegion(value: MiniMaxRegion | undefined): MiniMaxRegion {
  const configured = value ?? getMediaConfig().region?.trim().toLowerCase();
  if (!configured || configured === 'global') return 'global';
  if (configured === 'cn') return 'cn';
  throw new Error('MiniMax region must be "global" or "cn"');
}

export function resolveImageModel(value: string | undefined): MiniMaxImageModel {
  const model = value?.trim() || getMediaConfig().imageModel?.trim() || 'image-01';
  if ((IMAGE_MODELS as readonly string[]).includes(model)) return model as MiniMaxImageModel;
  throw new Error(`Unsupported MiniMax image model: ${model}. Supported models: ${IMAGE_MODELS.join(', ')}`);
}

function resolveBaseUrl(value: string | undefined): string | undefined {
  const baseUrl = value?.trim();
  if (!baseUrl) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error('MINIMAX_IMAGE_BASE_URL must be a valid HTTPS URL');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('MINIMAX_IMAGE_BASE_URL must be an HTTPS URL without credentials');
  }
  return parsed.toString().replace(/\/$/, '');
}

function resolveVideoBaseUrl(region: MiniMaxRegion, value: string | undefined): string {
  const configured = value?.trim()
    || getMediaConfig().videoUrl?.trim()
    || (region === 'cn' ? 'https://api.minimaxi.com' : 'https://api.minimax.io');
  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    throw new Error('MINIMAX_VIDEO_BASE_URL must be a valid HTTPS URL');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('MINIMAX_VIDEO_BASE_URL must be an HTTPS URL without credentials');
  }
  return parsed.toString().replace(/\/$/, '');
}

function normalizePrompt(value: string): string {
  const prompt = value.trim();
  if (!prompt) throw new Error('MiniMax image generation requires a non-empty prompt');
  if (prompt.length > MAX_PROMPT_LENGTH) {
    throw new Error(`MiniMax image prompt exceeds the ${MAX_PROMPT_LENGTH}-character limit`);
  }
  return prompt;
}

function sourceLabel(model: MiniMaxImageModel, index: number): string {
  return `minimax-${model}-${index + 1}`;
}

function safeError(error: unknown): Error {
  const message = sanitizeCredentials(error instanceof Error ? error.message : String(error));
  return new Error(message.slice(0, 1_000));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeMiniMaxVideoRequest(input: MiniMaxVideoGenerationRequest): {
  region: MiniMaxRegion;
  model: MiniMaxVideoModel;
  prompt: string;
  firstFrameImageUrl?: string;
  resolution: MiniMaxVideoResolution;
  duration: 5 | 10;
  ratio: MiniMaxVideoRatio;
} {
  const region = resolveRegion(input.region);
  const model = input.model ?? (getMediaConfig().videoModel?.trim() as MiniMaxVideoModel | undefined) ?? 'MiniMax-H3';
  if (model !== 'MiniMax-H3') throw new Error(`Unsupported MiniMax video model: ${model}`);
  const prompt = normalizePrompt(input.prompt);
  const resolution = input.resolution ?? '2K';
  if (resolution !== '2K') throw new Error(`Unsupported MiniMax video resolution: ${resolution}`);
  const duration = input.duration ?? 5;
  if (duration !== 5 && duration !== 10) throw new Error('MiniMax video duration must be 5 or 10 seconds');
  const ratio = input.ratio ?? 'adaptive';
  if (ratio !== 'adaptive' && ratio !== '16:9' && ratio !== '9:16' && ratio !== '1:1') {
    throw new Error('MiniMax video ratio must be adaptive, 16:9, 9:16, or 1:1');
  }
  let firstFrameImageUrl: string | undefined;
  if (input.firstFrameImageUrl !== undefined) {
    firstFrameImageUrl = input.firstFrameImageUrl.trim();
    let parsed: URL;
    try {
      parsed = new URL(firstFrameImageUrl);
    } catch {
      throw new Error('MiniMax first-frame image must be a public HTTPS URL');
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password
      || sanitizeCredentials(firstFrameImageUrl) !== firstFrameImageUrl) {
      throw new Error('MiniMax first-frame image must be an HTTPS URL without credentials');
    }
  }
  return { region, model, prompt, resolution, duration, ratio, ...(firstFrameImageUrl ? { firstFrameImageUrl } : {}) };
}

function videoRequestConfig(input: MiniMaxVideoGenerationRequest): {
  region: MiniMaxRegion;
  apiKey: string;
  baseUrl: string;
  model: MiniMaxVideoModel;
  prompt: string;
  firstFrameImageUrl?: string;
  resolution: MiniMaxVideoResolution;
  duration: 5 | 10;
  ratio: MiniMaxVideoRatio;
  timeoutMs: number;
} {
  const normalized = normalizeMiniMaxVideoRequest(input);
  const timeoutMs = input.timeoutMs ?? DEFAULT_IMAGE_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 5 * 60_000) {
    throw new Error('MiniMax video timeout must be between 1000 and 300000 milliseconds');
  }
  return {
    ...normalized,
    apiKey: requiredString(
      input.apiKey ?? (normalized.region === 'cn' ? getMediaConfig().cnKey : getMediaConfig().globalKey),
      normalized.region === 'cn' ? 'MINIMAX_CN_API_KEY' : 'MINIMAX_API_KEY',
    ),
    baseUrl: resolveVideoBaseUrl(normalized.region, input.baseUrl),
    timeoutMs,
  };
}

async function readMiniMaxJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  let body: Record<string, unknown> = {};
  if (text) {
    try {
      const parsed = JSON.parse(text);
      if (isRecord(parsed)) body = parsed;
    } catch {
      throw new Error('MiniMax video API returned invalid JSON');
    }
  }
  if (!response.ok) {
    const error = isRecord(body.error) && typeof body.error.message === 'string'
      ? body.error.message
      : typeof body.message === 'string'
        ? body.message
        : `HTTP ${response.status}`;
    throw new Error(`MiniMax video API failed: ${error}`);
  }
  if (isRecord(body.error) && typeof body.error.message === 'string') {
    throw new Error(`MiniMax video API failed: ${body.error.message}`);
  }
  return body;
}

function videoHeaders(apiKey: string): Headers {
  return new Headers({
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  });
}

function nestedTask(body: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!isRecord(body.task)) return undefined;
  return isRecord(body.task.task) ? body.task.task : body.task;
}

function taskError(task: Record<string, unknown>): string | undefined {
  if (typeof task.error === 'string') return task.error;
  if (isRecord(task.error) && typeof task.error.message === 'string') return task.error.message;
  return undefined;
}

function parseVideoTask(body: Record<string, unknown>): MiniMaxVideoTask {
  const task = nestedTask(body);
  const taskId = typeof body.task_id === 'string'
    ? body.task_id
    : typeof task?.id === 'string'
      ? task.id
      : undefined;
  if (!taskId) throw new Error('MiniMax video API response did not include a task ID');
  const providerStatus = typeof task?.status === 'string' ? task.status.toLowerCase() : 'pending';
  if (providerStatus === 'succeeded' || providerStatus === 'success' || providerStatus === 'completed') {
    const content = isRecord(task?.content) ? task.content : undefined;
    const downloadUrl = typeof content?.url === 'string' ? content.url : undefined;
    if (!downloadUrl) throw new Error('MiniMax video task succeeded without a download URL');
    return { taskId, status: 'succeeded', downloadUrl };
  }
  if (providerStatus === 'failed' || providerStatus === 'error' || providerStatus === 'cancelled' || providerStatus === 'canceled') {
    return { taskId, status: 'failed', ...(taskError(task ?? {}) ? { error: taskError(task ?? {}) } : {}) };
  }
  return { taskId, status: 'pending' };
}

/** Submit a billable MiniMax V2 task exactly once. Queue retry policy belongs to the caller. */
export async function createMiniMaxVideoTask(
  input: MiniMaxVideoGenerationRequest,
  dependencies: MiniMaxVideoTransport = {},
): Promise<MiniMaxVideoTask> {
  const config = videoRequestConfig(input);
  try {
    const response = await (dependencies.fetch ?? fetch)(`${config.baseUrl}/v2/video_generation`, {
      method: 'POST',
      headers: videoHeaders(config.apiKey),
      body: JSON.stringify({
        model: config.model,
        content: [
          { type: 'text', text: config.prompt },
          ...(config.firstFrameImageUrl ? [{
            type: 'image_url',
            image_url: { url: config.firstFrameImageUrl },
            role: 'first_frame',
          }] : []),
        ],
        resolution: config.resolution,
        duration: config.duration,
        ratio: config.ratio,
      }),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    return parseVideoTask(await readMiniMaxJson(response));
  } catch (error) {
    throw safeError(error);
  }
}

/** Query only the durable provider task. The temporary result URL is returned to the caller, never persisted. */
export async function queryMiniMaxVideoTask(
  input: Omit<MiniMaxVideoGenerationRequest, 'prompt'> & { taskId: string },
  dependencies: MiniMaxVideoTransport = {},
): Promise<MiniMaxVideoTask> {
  const taskId = requiredString(input.taskId, 'MiniMax video task ID');
  const config = videoRequestConfig({ ...input, prompt: 'query' });
  try {
    const response = await (dependencies.fetch ?? fetch)(
      `${config.baseUrl}/v2/query/video_generation/${encodeURIComponent(taskId)}`,
      {
        method: 'GET',
        headers: videoHeaders(config.apiKey),
        signal: AbortSignal.timeout(config.timeoutMs),
      },
    );
    const result = parseVideoTask(await readMiniMaxJson(response));
    if (result.taskId !== taskId) throw new Error('MiniMax video API returned a mismatched task ID');
    return result;
  } catch (error) {
    throw safeError(error);
  }
}

function resolveDefaultImageEndpoint(provider: 'minimax' | 'minimax-cn', model: MiniMaxImageModel): string {
  const host = provider === 'minimax-cn' ? 'https://api.minimaxi.com' : 'https://api.minimax.io';
  return isMiniMaxH3ImageModel(model) ? `${host}/v1/images/generations` : `${host}/v1/image_generation`;
}

function detectImageMimeType(bytes: Uint8Array): string | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  return undefined;
}

function decodeBase64Image(value: string): MiniMaxImageContent {
  const match = value.match(/^data:([^;,]+);base64,(.+)$/s);
  const data = (match?.[2] ?? value).replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
    throw new Error('MiniMax image generation returned invalid base64 image data');
  }
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_GENERATED_IMAGE_BYTES) {
    throw new Error(`MiniMax image generation returned an image outside the ${MAX_GENERATED_IMAGE_BYTES}-byte limit`);
  }
  const mimeType = detectImageMimeType(bytes);
  if (!mimeType) throw new Error('MiniMax image generation returned an unrecognized image payload');
  return { type: 'image', mimeType, data };
}

async function downloadImageUrlToContent(rawUrl: string, timeoutMs: number): Promise<MiniMaxImageContent> {
  if (rawUrl.startsWith('data:')) return decodeBase64Image(rawUrl);
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('MiniMax returned an invalid image download URL');
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password
    || host === 'localhost' || host.endsWith('.local') || isIP(host) !== 0) {
    throw new Error('Refused unsafe MiniMax image download URL');
  }
  const res = await fetch(parsed, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`Failed to download generated image: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length === 0 || bytes.length > MAX_GENERATED_IMAGE_BYTES) {
    throw new Error(`MiniMax image generation returned an image outside the ${MAX_GENERATED_IMAGE_BYTES}-byte limit`);
  }
  const mimeType = detectImageMimeType(bytes);
  if (!mimeType) throw new Error('MiniMax image generation returned an unrecognized image payload');
  return { type: 'image', mimeType, data: Buffer.from(bytes).toString('base64') };
}

function postHttpsWithLongTimeout(
  url: string,
  body: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ status: number; ok: boolean; text: () => Promise<string> }> {
  const signal = AbortSignal.timeout(timeoutMs);
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpsRequest(url, { method: 'POST', headers, agent: false, signal }, (res) => {
      const status = res.statusCode ?? 0;
      resolvePromise({
        status,
        ok: status >= 200 && status < 300,
        text: () => consumeStreamText(res),
      });
    });
    req.on('error', rejectPromise);
    req.end(body);
  });
}

const defaultImageGenerator: MiniMaxImageGenerator = async (input) => {
  const endpoint = input.baseUrl ?? resolveDefaultImageEndpoint(input.provider, input.model);
  const h3 = isMiniMaxH3ImageModel(input.model);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${input.apiKey}`,
    'Content-Type': 'application/json',
  };

  let payload: Record<string, unknown>;
  if (h3) {
    if (input.subjectImages && input.subjectImages.length > 0) {
      throw new Error('MiniMax H3 image generation accepts text input only');
    }
    if (input.seed !== undefined) throw new Error('MiniMax H3 image generation does not support seed');
    if (input.n !== undefined && (!Number.isSafeInteger(input.n) || input.n < 1 || input.n > 10)) {
      throw new Error('MiniMax H3 image count must be an integer between 1 and 10');
    }
    let size: string | undefined;
    if (input.width !== undefined || input.height !== undefined) {
      const w = input.width;
      const h = input.height;
      if (!w || !h || !Number.isSafeInteger(w) || !Number.isSafeInteger(h)
        || w < 1 || h < 1 || w * h < 655_360 || w * h > 20_000_000 || w > 3 * h || h > 3 * w) {
        throw new Error('MiniMax H3 requires both dimensions, 655360 to 20000000 pixels, and a ratio from 1:3 to 3:1');
      }
      if (input.aspectRatio !== undefined) {
        throw new Error('MiniMax H3 accepts either explicit dimensions or an aspect ratio');
      }
      size = `${w}x${h}`;
    }
    if (input.promptOptimizer === false && !size && !input.aspectRatio) {
      throw new Error('MiniMax H3 requires dimensions or an aspect ratio when prompt enhancement is disabled');
    }
    payload = {
      model: input.model,
      prompt: input.prompt,
      response_format: 'b64_json',
      ...(size ? { size } : {}),
      ...(input.aspectRatio !== undefined ? { aspect_ratio: input.aspectRatio } : {}),
      ...(input.n !== undefined ? { n: input.n } : {}),
      ...(input.promptOptimizer !== undefined ? { disable_prompt_enhanced: !input.promptOptimizer } : {}),
    };
  } else {
    if (input.n !== undefined && (!Number.isSafeInteger(input.n) || input.n < 1 || input.n > MAX_STANDARD_IMAGE_COUNT)) {
      throw new Error(`MiniMax image generation n must be an integer between 1 and ${MAX_STANDARD_IMAGE_COUNT}`);
    }
    const subjectReference = (input.subjectImages ?? []).map((img) => ({
      type: 'character',
      image_file: `data:${img.mimeType};base64,${img.data}`,
    }));
    payload = {
      model: input.model,
      prompt: input.prompt,
      response_format: 'base64',
      ...(subjectReference.length > 0 ? { subject_reference: subjectReference } : {}),
      ...(input.aspectRatio !== undefined ? { aspect_ratio: input.aspectRatio } : {}),
      ...(input.width !== undefined ? { width: input.width } : {}),
      ...(input.height !== undefined ? { height: input.height } : {}),
      ...(input.seed !== undefined ? { seed: input.seed } : {}),
      ...(input.n !== undefined ? { n: input.n } : {}),
      ...(input.promptOptimizer !== undefined ? { prompt_optimizer: input.promptOptimizer } : {}),
    };
  }

  const body = JSON.stringify(payload);
  const response = h3
    ? await postHttpsWithLongTimeout(endpoint, body, headers, input.timeoutMs)
    : await fetch(endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(input.timeoutMs) });
  const responseText = await response.text();
  let parsed: Record<string, unknown> = {};
  if (responseText) {
    try {
      const json = JSON.parse(responseText);
      if (isRecord(json)) parsed = json;
    } catch {
      throw new Error('MiniMax image generation returned invalid JSON');
    }
  }

  if (h3) {
    const errObj = isRecord(parsed.error) ? parsed.error : undefined;
    if (!response.ok || errObj) {
      throw new Error(
        (typeof errObj?.message === 'string' && errObj.message)
        || `MiniMax H3 image generation failed with HTTP ${response.status}`,
      );
    }
    const items = Array.isArray(parsed.data) ? parsed.data : [];
    const output: MiniMaxImageContent[] = [];
    const warnings: string[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!isRecord(item)) {
        warnings.push(`Image ${i + 1}: missing image data`);
        continue;
      }
      if (isRecord(item.error)) {
        const msg = typeof item.error.message === 'string' ? item.error.message : typeof item.error.code === 'string' ? item.error.code : 'generation failed';
        warnings.push(sanitizeCredentials(`Image ${i + 1}: ${msg}`));
      } else if (typeof item.b64_json === 'string') {
        output.push(decodeBase64Image(item.b64_json));
      } else if (typeof item.url === 'string') {
        output.push(await downloadImageUrlToContent(item.url, input.timeoutMs));
      } else {
        warnings.push(`Image ${i + 1}: missing image data`);
      }
    }
    if (output.length === 0) {
      throw new Error(warnings.join('; ') || 'MiniMax H3 image generation returned no images');
    }
    return {
      ...(typeof parsed.request_id === 'string' ? { responseId: parsed.request_id } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      output,
    };
  }

  const baseResp = isRecord(parsed.base_resp) ? parsed.base_resp : undefined;
  const statusCode = typeof baseResp?.status_code === 'number' ? baseResp.status_code : undefined;
  if (!response.ok || (statusCode !== undefined && statusCode !== 0)) {
    const msg = typeof baseResp?.status_msg === 'string' && baseResp.status_msg.trim()
      ? `MiniMax image generation failed: ${baseResp.status_msg.trim()}`
      : statusCode !== undefined
        ? `MiniMax image generation failed with status code ${statusCode}`
        : `MiniMax image generation failed with HTTP ${response.status}`;
    throw new Error(msg);
  }
  const dataObj = isRecord(parsed.data) ? parsed.data : undefined;
  const output: MiniMaxImageContent[] = [];
  if (Array.isArray(dataObj?.image_urls)) {
    for (const url of dataObj.image_urls) {
      if (typeof url === 'string') output.push(await downloadImageUrlToContent(url, input.timeoutMs));
    }
  }
  if (Array.isArray(dataObj?.image_base64)) {
    for (const b64 of dataObj.image_base64) {
      if (typeof b64 === 'string') output.push(decodeBase64Image(b64));
    }
  }
  if (output.length === 0) throw new Error('MiniMax image generation returned no images');
  return {
    ...(typeof parsed.id === 'string' ? { responseId: parsed.id } : {}),
    output,
  };
};

/**
 * Generates images only after an explicit operator request, then immediately
 * moves the provider result into Memorix's content-addressed asset store.
 */
export async function generateMiniMaxImages(
  input: MiniMaxImageGenerationInput,
  dependencies: { generate?: MiniMaxImageGenerator } = {},
): Promise<GeneratedMiniMaxImages> {
  const prompt = normalizePrompt(input.prompt);
  const region = resolveRegion(input.region);
  const provider = region === 'cn' ? 'minimax-cn' : 'minimax';
  const model = resolveImageModel(input.model);
  const apiKey = requiredString(
    input.apiKey ?? (region === 'cn' ? getMediaConfig().cnKey : getMediaConfig().globalKey),
    region === 'cn' ? 'MINIMAX_CN_API_KEY' : 'MINIMAX_API_KEY',
  );
  const baseUrl = resolveBaseUrl(input.baseUrl ?? getMediaConfig().imageUrl);
  const h3 = isMiniMaxH3ImageModel(model);
  const timeoutMs = input.timeoutMs ?? (h3 ? MINIMAX_H3_IMAGE_TIMEOUT_MS : DEFAULT_IMAGE_TIMEOUT_MS);
  const minTimeout = h3 ? MINIMAX_H3_IMAGE_TIMEOUT_MS : 1_000;
  const maxTimeout = h3 ? 2_147_483_647 : 5 * 60_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < minTimeout || timeoutMs > maxTimeout) {
    throw new Error(`MiniMax image timeout must be between ${minTimeout} and ${maxTimeout} milliseconds`);
  }

  let generated: { responseId?: string; output: MiniMaxImageContent[]; warnings?: string[] };
  try {
    generated = await (dependencies.generate ?? defaultImageGenerator)({
      provider,
      model,
      apiKey,
      ...(baseUrl ? { baseUrl } : {}),
      prompt,
      ...(input.n !== undefined ? { n: input.n } : {}),
      ...(input.aspectRatio !== undefined ? { aspectRatio: input.aspectRatio } : {}),
      ...(input.width !== undefined ? { width: input.width } : {}),
      ...(input.height !== undefined ? { height: input.height } : {}),
      ...(input.seed !== undefined ? { seed: input.seed } : {}),
      ...(input.promptOptimizer !== undefined ? { promptOptimizer: input.promptOptimizer } : {}),
      ...(input.subjectImages !== undefined && input.subjectImages.length > 0 ? { subjectImages: input.subjectImages } : {}),
      timeoutMs,
    });
  } catch (error) {
    throw safeError(error);
  }

  if (generated.output.length === 0) throw new Error('MiniMax image generation returned no images');
  const assets = await Promise.all(generated.output.map((image, index) => importMediaBuffer({
    dataDir: input.dataDir,
    projectId: input.projectId,
    bytes: Buffer.from(image.data, 'base64'),
    filename: sourceLabel(model, index),
    sourceKind: 'minimax-image',
    sourceLabel: sourceLabel(model, index),
    provider,
    model,
    ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
  })));

  return {
    provider,
    model,
    ...(generated.responseId ? { responseId: generated.responseId } : {}),
    assets,
    ...(generated.warnings?.length ? { warnings: generated.warnings } : {}),
  };
}
