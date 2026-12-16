/**
 * Direct memcode CLI entry — launches the official Pi coding agent (`pi`)
 * with the Memorix memory extension auto-injected.
 */

import { resolveOfficialPiLauncher } from './memcode-bootstrap.js';
import { installCliPipeErrorGuard } from './pipe-errors.js';

installCliPipeErrorGuard();

async function main(): Promise<void> {
  try {
    const { runCli } = await resolveOfficialPiLauncher();
    await runCli(process.argv.slice(2));
  } catch (err) {
    console.error('Failed to start memcode:', err instanceof Error ? err.message : err);
    process.exit(1);
  }
}

void main();
