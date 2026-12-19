// One SDK process per operation. The adapter provides a new local data directory per target.
import { readFileSync } from 'node:fs';
import { createMemoryClient, createWorkspaceMemoryAnchor } from '../../dist/sdk.js';
import { modules } from '../../dist/native-memory.js';

const request = JSON.parse(readFileSync(0, 'utf8'));
const dataDir = process.cwd();
if (process.env.MEMORIX_DATA_DIR !== dataDir || process.env.MEMORIX_EMBEDDING !== 'off') {
  throw new Error('Run this helper through the isolated adapter.');
}
const anchor = createWorkspaceMemoryAnchor({ workspaceId: 'vibemem', rootPath: dataDir });
const client = await createMemoryClient({ anchor, dataDir, silent: true });
try {
  const { redactCredentials } = await modules['memory/secret-filter.js']();
  const { countTextTokens } = await modules['compact/token-budget.js']();
  if (request.op === 'add') {
    const stored = [];
    for (const [session, summary] of request.entries) {
      const { observation } = await client.store({
        entityName: session, sessionId: session, topicKey: 'vmb-' + session,
        type: 'discovery', title: 'Earlier issue ' + session,
        narrative: redactCredentials(summary), source: 'manual',
      });
      if (observation.sessionId !== session) throw new Error('Session attribution lost');
      stored.push(session);
    }
    console.log(JSON.stringify({ stored }));
  } else if (request.op === 'search') {
    const hits = await client.search({ query: request.query, limit: request.limit, quality: 'fast' });
    const results = [];
    let budget = 600;
    for (const hit of hits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0))) {
      const row = await client.get(hit.id);
      if (!row?.sessionId || row.status !== 'active') continue;
      const content = redactCredentials(row.title + '\n' + row.narrative);
      const tokens = countTextTokens(content + '\n\n');
      if (tokens > budget) continue;
      results.push({ id: 'obs:' + row.id + '@' + client.projectId, source_session_id: row.sessionId,
        content, score: hit.score ?? 0, metadata: { tokens } });
      budget -= tokens;
    }
    console.log(JSON.stringify(results));
  } else throw new Error('Unknown operation');
} finally {
  await client.close();
}
