// Keep the heap-selecting parent small. A URL keeps the runtime out of this
// bundle and resolves it next to the launcher even when --cwd changes.
import { existsSync } from 'node:fs';
const remoteRead = new URL('./remote-read-entry.js', import.meta.url);

// Personal commands can share the device token. Only project reads use this entry.
function isRemoteReadInvocation() {
  const argv = process.argv;
  const env = process.env;
  if (env.MEMORIX_REMOTE_URL === undefined && env.MEMORIX_REMOTE_DEVICE_TOKEN === undefined) return false;
  if (argv.some(arg => arg === '--help' || arg === '-h' || arg === '--version')) return false;
  let index = 2;
  const skipGlobals = () => {
    while (index < argv.length) {
      if (/^--(?:cwd|project-root|as|actor)$/.test(argv[index])) index += 2;
      else if (/^--(?:cwd|project-root|as|actor)=/.test(argv[index])) index += 1;
      else break;
    }
  };
  skipGlobals();
  if (argv[index] === 'search') return true;
  if (argv[index++] !== 'memory') return false;
  skipGlobals();
  return argv[index] === 'search' || argv[index] === 'detail';
}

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
if (process.argv.length === 3 && process.argv[2] === '--version' && typeof __MEMORIX_VERSION__ === 'string') {
  console.log(__MEMORIX_VERSION__);
} else if (isRemoteReadInvocation() && existsSync(remoteRead)) {
  await import(remoteRead.href);
} else {
  await import(target.href);
}
