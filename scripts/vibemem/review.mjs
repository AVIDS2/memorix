// Trusted, offline preparation. The parent passes verified summaries over stdin.
import { readFileSync } from 'node:fs';
import { modules } from '../../dist/native-memory.js';
import { compareReplay, plan } from '../benchmark-experience.mjs';

const { id, entries, pair } = JSON.parse(readFileSync(0, 'utf8'));
const { redactCredentials } = await modules['memory/secret-filter.js']();
const { countTextTokens } = await modules['compact/token-budget.js']();
const task = plan().find(t => t.id === id);
if (!task) throw new Error('Unknown task');
if (pair) compareReplay(pair);
const summaries = entries.map(([source, summary]) => {
  const content = redactCredentials('Earlier issue ' + source + '\n' + summary);
  return { source, content, tokens: countTextTokens(content + '\n\n') };
});
console.log(JSON.stringify({ task, summaries }));
