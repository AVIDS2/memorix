// A status probe should not have to load the indexing engine or TypeScript.
import { runMain } from 'citty';
import { normalizeCliInvocation } from './invocation.js';
import { installCliPipeErrorGuard } from './pipe-errors.js';
import resources from './commands/resources.js';

installCliPipeErrorGuard();
normalizeCliInvocation();
runMain(resources, { rawArgs: process.argv.slice(3) });
