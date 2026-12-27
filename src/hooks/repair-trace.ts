import { createHash } from 'node:crypto';
import { containsCredential } from '../memory/secret-filter.js';
import { declinesMemory } from '../memory/prompt-privacy.js';
import type { NormalizedHookInput } from './types.js';

// Single-turn, per-host state. A green rerun is a candidate for review, never
// an attestation that the edit was correct or that it caused the recovery.
export function createRepairTrace() {
  let scope = '';
  let pending: { suite: string; command: string; edit?: string; total: number; failed: number } | undefined;
  return (input: NormalizedHookInput) => {
    const key = JSON.stringify([input.agent, input.cwd, input.sessionId]);
    if (scope !== key || input.event === 'user_prompt' || input.event.includes('compact') || input.event.startsWith('session_')) {
      pending = undefined;
      scope = input.event === 'user_prompt' && input.userPrompt && !declinesMemory(input.userPrompt) &&
        !containsCredential(input.userPrompt) ? key : '';
      return;
    }
    if (input.event !== 'post_tool' || !scope) return;
    if (input.toolName === 'edit' || input.toolName === 'write') {
      const file = input.filePath?.replaceAll('\\', '/');
      if (pending && input.raw.isError === false && file && !file.startsWith('/') && !file.includes('..') &&
        /^[\w./-]{1,160}\.(?:py|[jt]sx?|[cm]js)$/.test(file) && !/(?:^|\/)(?:tests?\/|test_)|\.(?:spec|test)\./i.test(file)) {
        pending.edit = file;
      } else pending = undefined;
      return;
    }
    if (input.toolName !== 'bash') return;
    const cmd = input.command?.trim();
    if (!cmd || !/^(?:python(?:3)? -m )?pytest(?: [\w./:= -]+)?$/.test(cmd) || containsCredential(cmd)) {
      pending = undefined;
      return;
    }
    const command = createHash('sha256').update(cmd).digest('hex');
    const tail = input.toolResult?.slice(-8192).replaceAll('\\', '/').replace(/\x1b\[[0-9;]*m/g, '') ?? '';
    const failed = Number(tail.match(/\b(\d+) failed\b/)?.[1] ?? 0);
    const passed = Number(tail.match(/\b(\d+) passed\b/)?.[1] ?? 0);
    const previous = pending;
    pending = undefined;
    if (/\b\d+ (?:errors?|xfailed|skipped)\b/i.test(tail)) return;
    if (input.raw.isError === true && failed > 0) {
      const files = new Set([...tail.matchAll(/^FAILED ([\w./-]{1,160}\.py)::/gm)].map(m => m[1]));
      const [suite] = files;
      if (files.size === 1 && !suite.startsWith('/') && !suite.includes('..')) {
        pending = { suite, command, failed, total: failed + passed };
      }
      return;
    }
    if (previous?.edit && input.raw.isError === false && command === previous.command &&
      !failed && passed >= previous.total && !/^FAILED /m.test(tail)) {
      return { suite: previous.suite, edit: previous.edit, failed: previous.failed, passed };
    }
  };
}
