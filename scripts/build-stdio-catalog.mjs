import { writeFile } from 'node:fs/promises';
import { buildStdioCatalog } from '../dist/cli/stdio-runtime.js';

const tools = await buildStdioCatalog();
if (!tools.length || new Set(tools.map(tool => tool.name)).size !== tools.length) {
  throw new Error('Missing or duplicate stdio tools');
}
await writeFile(new URL('../dist/cli/stdio-tools.json', import.meta.url), JSON.stringify(tools));
