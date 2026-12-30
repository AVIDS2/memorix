import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { PipelineOptions } from '@huggingface/transformers';

interface Reply { ready?: boolean; data?: Float32Array; failed?: boolean }

// Source, SDK and CLI bundles all ship with this same entry. No lookup via
// the user's workspace, PATH or a user-controlled command string.
function workerEntry() {
    const here = fileURLToPath(import.meta.url).replaceAll('\\', '/');
    const relative = here.includes('/dist/cli/') ? '../../src/embedding/'
        : here.includes('/dist/') ? '../src/embedding/' : './';
    return fileURLToPath(new URL(relative + 'minilm-worker.mjs', import.meta.url));
}

/** Called only from the provider's serial inference queue, after repeated
 * unloads. A single session is owned by the same IdleModel as in-process use. */
export async function isolatedMiniLM(options: PipelineOptions, settings: object) {
    const entry = workerEntry();
    if (!existsSync(entry)) return; // Third-party single-file bundles.
    const child = fork(entry, [], {
        execArgv: [], serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    child.unref();
    let ended = false;
    let pending: ((reply?: Reply) => void) | undefined;
    const stopped = new Promise<void>(resolve => {
        const end = () => {
            ended = true;
            pending?.();
            resolve();
        };
        child.once('exit', end);
        child.once('error', () => {
            if (!child.pid) end();
            else child.kill();
        });
    });
    child.on('message', (reply: Reply) => pending?.(reply));
    const dispose = async () => {
        if (ended) return;
        child.ref();
        const timer = setTimeout(() => child.kill(), 2000);
        try {
            if (child.connected) child.send({ op: 'close' }, error => { if (error) child.kill(); });
            else child.kill();
            await stopped;
        } finally { clearTimeout(timer); }
    };
    const request = (message: object) => new Promise<Reply>((resolve, reject) => {
        if (ended || !child.connected) return reject(new Error('MiniLM worker unavailable'));
        child.ref();
        child.channel?.ref();
        pending = reply => {
            pending = undefined;
            child.channel?.unref();
            child.unref();
            if (!reply || reply.failed) reject(new Error('MiniLM worker failed'));
            else resolve(reply);
        };
        child.send(message, error => { if (error) pending?.(); });
    });
    try {
        if (!(await request({ op: 'open', options, settings })).ready) throw new Error('MiniLM unavailable');
    } catch (error) {
        await dispose();
        throw error;
    }
    return Object.assign(async (texts: string[], _options: { pooling: 'mean'; normalize: boolean }) => {
        const { data } = await request({ op: 'encode', texts });
        if (!data) throw new Error('Missing MiniLM output');
        return { data, dispose: () => {} };
    }, { dispose });
}
