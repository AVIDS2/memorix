/** Resolve a public package export once. Never search for source files. */
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentCapabilities } from "memorix/agent";

let runtime: Promise<AgentCapabilities> | undefined;
export function resetMemorixModuleRootForTests(): void {
	runtime = undefined;
}

async function loadRuntime(): Promise<AgentCapabilities> {
	const configured = process.env.MEMORIX_PACKAGE_ROOT;
	const local = createRequire(import.meta.url);
	const entries = configured
		? [() => createRequire(join(configured, "package.json")).resolve("memorix/agent")]
		: [
				() => local.resolve("@memorix/runtime/agent"),
				() => local.resolve("memorix/agent"),
				// Development workspace has a private package boundary of its own.
				() => createRequire(new URL("../../../../package.json", import.meta.url)).resolve("memorix/agent"),
			];
	let entry: string | undefined;
	for (const resolve of entries) {
		try {
			entry = resolve();
			break;
		} catch {
			// Continue only on resolution. Never fall back after module evaluation.
		}
	}
	if (!entry) throw new Error("Memorix agent API missing. Install the matching runtime or run npm run build.");
	const api = await import(pathToFileURL(entry).href);
	if (api.version !== 1 || !api.capabilities) throw new Error("Incompatible Memorix agent API. Expected v1.");
	return api.capabilities;
}

export async function memoryService<K extends keyof AgentCapabilities>(
	key: K,
): Promise<Awaited<ReturnType<AgentCapabilities[K]>>> {
	const services = await (runtime ??= loadRuntime().catch((error) => {
		runtime = undefined;
		throw error;
	}));
	if (!Object.hasOwn(services, key)) throw new Error("Unsupported memory service: " + key);
	return services[key]() as Promise<Awaited<ReturnType<AgentCapabilities[K]>>>;
}
