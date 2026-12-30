// Keep the heap-selecting parent small. A URL keeps the runtime out of this
// bundle and resolves it next to the launcher even when --cwd changes.
import { existsSync } from 'node:fs';
const stdio = new URL('./stdio-entry.js', import.meta.url);
const resources = new URL('./resources-entry.js', import.meta.url);
const piped = process.argv.length === 2 && (!process.stdin.isTTY || !process.stdout.isTTY);
const serves = process.argv[2] === 'serve' && !process.argv.some(a => a === '-h' || a === '--help');
const target = process.argv[2] === 'resources' && existsSync(resources) ? resources
  : (serves || piped) && existsSync(stdio) ? stdio
  : new URL('./index-runtime.js', import.meta.url);
await import(target.href);
