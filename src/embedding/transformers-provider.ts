import { IdleModel } from './idle-model.js';
import { isolatedMiniLM } from './minilm-session.js';
import { resourcePolicy } from '../config/resources.js';
/**
 * Transformers.js Provider
 *
 * Local embedding using @huggingface/transformers (HuggingFace).
 * Model: Xenova/all-MiniLM-L6-v2 (384 dimensions, ~22MB quantized)
 *
 * Key advantages over fastembed:
 *   - Uses the Transformers.js inference backend available on this platform
 *   - Works out-of-the-box on Windows, macOS, Linux
 *   - Supports quantized models (q8, q4) for smaller footprint
 *
 * This is an optional dependency — if @huggingface/transformers is not
 * installed, the provider module gracefully falls back to the next option.
 *
 * Inspired by Mem0's multi-provider embedding architecture.
 */

import {
  localProfiles,
  UnsupportedEmbeddingModalityError,
  validateEmbeddingInput,
  type EmbeddingInput,
  type EmbeddingModality,
  type EmbeddingOptions,
  type EmbeddingProvider,
} from './provider.js';
import { createHash } from 'node:crypto';
import { freemem } from 'node:os';

const MAX_CACHE_SIZE = 5000;

function cacheKey(text: string): string {
    return createHash('sha256').update(text).digest('hex');
}

export class TransformersProvider implements EmbeddingProvider {
    readonly name = localProfiles.transformers.name;
    readonly dimensions = localProfiles.transformers.dimensions;
    readonly supportedModalities: readonly EmbeddingModality[] = ['text'];

    // Keep the model's exact float32 output, never a view of a whole batch.
    private readonly cache = new Map<string, Float32Array>();
    private cacheBytes = 0;
    private tail: Promise<void> = Promise.resolve();
    private bulk = false;
    private cooldown?: NodeJS.Timeout;
    private loads = 0;

    private readonly engine = new IdleModel(
        async () => {
            const transformers = await import('@huggingface/transformers');
            const profile = resourcePolicy().profile;
            // Small Windows requests spend more on the native thread pool
            // than on inference. Keep parallelism for sustained imports.
            const single = process.platform === 'win32' && profile === 'auto' && !this.bulk;
            const options = {
                dtype: 'q8' as const,
                session_options: {
                    enableCpuMemArena: this.bulk || profile === 'performance',
                    ...(single ? { intraOpNumThreads: 1 } : {}),
                },
            };
            // Native allocator retention grows across repeated session creation.
            // Keep ordinary use in process and bound lifetime reloads in a host.
            if (++this.loads > 8 && !transformers.env.useCustomCache) {
                const { cacheDir, localModelPath, allowRemoteModels, allowLocalModels, useFSCache } = transformers.env;
                const session = await isolatedMiniLM(options, {
                    cacheDir, localModelPath, allowRemoteModels, allowLocalModels, useFSCache,
                });
                if (session) return session;
            }
            return transformers.pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', options);
        },
        () => { this.cache.clear(); this.cacheBytes = 0; },
        async model => { await (model as { dispose?: () => Promise<void> }).dispose?.(); },
    );

    async releaseIdle() {
        // A pending import owns its session until it completes. In particular
        // do not cancel its cooldown if an idle sweep races with inference.
        const timer = this.cooldown;
        const released = await this.engine.releaseIdle();
        if (released && timer && this.cooldown === timer) this.endBurst();
        return released;
    }

    private endBurst() {
        clearTimeout(this.cooldown);
        this.cooldown = undefined;
        this.bulk = false;
    }

    // Replace the query session, never run a second model alongside it. Append
    // retirement to the same queue as inference so steady queries cannot keep
    // an import's high-water allocation alive indefinitely.
    private scheduleRetirement() {
        const timer = setTimeout(() => {
            this.tail = this.tail.then(async () => {
                if (this.cooldown !== timer) return;
                this.endBurst();
                await this.engine.releaseIdle();
            });
        }, 2000).unref();
        this.cooldown = timer;
    }

    static async create(): Promise<TransformersProvider> {
        const provider = new TransformersProvider();
        await provider.engine.use(async () => undefined);
        return provider;
    }

    async embedInput(input: EmbeddingInput, _options: EmbeddingOptions = {}): Promise<number[]> {
        validateEmbeddingInput(input);
        if (input.modality !== 'text') {
            throw new UnsupportedEmbeddingModalityError(this.name, input.modality);
        }
        return this.embed(input.text);
    }

    async embedInputs(inputs: EmbeddingInput[], options: EmbeddingOptions = {}): Promise<number[][]> {
        // Keep single-input tokenization/quantization for this API.
        const results: number[][] = [];
        for (const input of inputs) results.push(await this.embedInput(input, options));
        return results;
    }

    async embed(text: string): Promise<number[]> {
        return (await this.embedBatch([text]))[0];
    }

    embedBatch(texts: string[]): Promise<number[][]> {
        // One native session per provider. Queue overlapping calls before checking
        // the cache, so followers reuse results, and never retain a finished batch.
        const run = this.tail.then(() => this.encode(texts));
        this.tail = run.then(() => undefined, () => undefined);
        return run;
    }

    private async encode(texts: string[]): Promise<number[][]> {
        const results: number[][] = new Array(texts.length);
        const missing: number[] = [];
        const keys = texts.map(cacheKey);
        for (let i = 0; i < texts.length; i++) {
            const hit = this.cache.get(keys[i]);
            if (hit) {
                this.cache.delete(keys[i]);
                this.cache.set(keys[i], hit);
                results[i] = Array.from(hit);
            } else missing.push(i);
        }
        if (!missing.length) return results;
        const { cacheBytes: budget, profile } = resourcePolicy();
        const importing = missing.length >= 16 && profile === 'auto'
            && (this.bulk || freemem() >= 2 * 1024 ** 3);
        if (importing) {
            if (this.cooldown) {
                clearTimeout(this.cooldown);
                this.cooldown = undefined;
            }
            if (!this.bulk) await this.engine.releaseIdle();
            this.bulk = true;
        }
        try {
            await this.infer(texts, keys, missing, results, budget);
        } catch (error) {
            if (this.loads > 8) await this.engine.releaseIdle();
            throw error;
        } finally {
            if (importing) this.scheduleRetirement();
        }
        return results;
    }

    private async infer(texts: string[], keys: string[], missing: number[], results: number[][], budget: number) {
        await this.engine.use(async model => {
            for (let start = 0; start < missing.length;) {
                // Bound padded work for large imports. Never crop the input text.
                let end = start;
                let longest = 1;
                while (end < missing.length && end - start < 128) {
                    longest = Math.max(longest, texts[missing[end]].length);
                    if (end > start && longest * (end - start + 1) > 65536) break;
                    end++;
                }
                const batch = missing.slice(start, end).map(i => texts[i]);
                const output = await model(batch, { pooling: 'mean', normalize: true });
                try {
                    const data = output.data;
                    if (!(data instanceof Float32Array) || data.length !== batch.length * this.dimensions) {
                        throw new Error('Unexpected MiniLM embedding shape or dtype');
                    }
                    for (let i = start; i < end; i++) {
                        const offset = (i - start) * this.dimensions;
                        const vector = data.slice(offset, offset + this.dimensions);
                        if (!vector.every(Number.isFinite)) throw new Error('Invalid MiniLM vector');
                        results[missing[i]] = Array.from(vector);
                        this.cacheSet(keys[missing[i]], vector, budget);
                    }
                } finally {
                    output.dispose?.();
                }
                start = end;
            }
        });
    }

    private cacheSet(key: string, value: Float32Array, budget: number): void {
        if (value.byteLength > budget) return;
        const existing = this.cache.get(key);
        if (existing) {
            this.cache.delete(key);
            this.cacheBytes -= existing.byteLength;
        }
        while (this.cache.size >= MAX_CACHE_SIZE || this.cacheBytes + value.byteLength > budget) {
            const oldest = this.cache.keys().next().value;
            if (oldest === undefined) break;
            this.cacheBytes -= this.cache.get(oldest)!.byteLength;
            this.cache.delete(oldest);
        }
        this.cache.set(key, value);
        this.cacheBytes += value.byteLength;
    }
}
