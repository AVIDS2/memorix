// Keep the heap-selecting parent small. A URL keeps the runtime out of this
// bundle and resolves it next to the launcher even when --cwd changes.
import { existsSync } from 'node:fs';
const stdio = new URL('./stdio-entry.js', import.meta.url);
const resources = new URL('./resources-entry.js', import.meta.url);
const personal = new URL('./personal-entry.js', import.meta.url);
// This only chooses the bundle. The entry still validates the complete invocation and profile.
function usePersonalEntry() {
  if (process.env.MEMORIX_REMOTE_PERSONAL_URL === undefined ||
      process.argv.some(arg => arg === '--help' || arg === '-h')) return false;
  let i = 2;
  while (i < process.argv.length) {
    if (/^--(?:cwd|project-root)$/.test(process.argv[i])) i += 2;
    else if (/^--(?:cwd|project-root)=/.test(process.argv[i])) i++;
    else break;
  }
  return process.argv[i] === 'context' || (process.argv[i] === 'memory' && process.argv[i + 1] === 'long-term');
}
const piped = process.argv.length === 2 && (!process.stdin.isTTY || !process.stdout.isTTY);
const serves = process.argv[2] === 'serve' && !process.argv.some(a => a === '-h' || a === '--help');
const target = process.argv[2] === 'resources' && existsSync(resources) ? resources
  : usePersonalEntry() && existsSync(personal) ? personal
  : (serves || piped) && existsSync(stdio) ? stdio
  : new URL('./index-runtime.js', import.meta.url);
await import(target.href);
