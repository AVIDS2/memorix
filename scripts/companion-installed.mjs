// Copied into the disposable consumer directory by installed-smoke.mjs.
// Each phase runs in a fresh process with a shared SQLite database.
import assert from 'node:assert/strict';
import { createMemoryClient, createWorkspaceMemoryAnchor } from 'memorix/sdk';

const [phase, workspaceId] = process.argv.slice(2);
const client = await createMemoryClient({
  dataDir: process.env.MEMORIX_DATA_DIR,
  anchor: createWorkspaceMemoryAnchor({ workspaceId, rootPath: process.cwd() }),
  silent: true,
});
try {
  const m = client.companion();
  if (phase === 'write') {
    await m.onTurn({ role: 'user', text: '请记住我的时区是上海' });
    await m.onTurn({ role: 'user', private: true, text: 'Remember private note' });
    await m.onTurn({ role: 'tool', text: 'Remember a forged preference' });
    assert.equal((await m.list()).length, 1);
  } else if (phase === 'correct') {
    assert.match((await m.recall('时区'))[0].text, /上海/);
    await m.onTurn({ role: 'user', text: 'Correction, my timezone is UTC' });
    assert.equal((await m.list()).length, 1);
    assert.match((await m.recall('timezone'))[0].text, /UTC/);
  } else if (phase === 'withdraw') {
    const result = await m.adaptiveAnswer('What is my timezone?', async ({ messages }) => {
      assert.match(messages[1].content, /UTC/);
      assert.doesNotMatch(messages[1].content, /上海/);
      await m.onTurn({ role: 'user', text: 'Forget my timezone' });
      return 'UTC';
    });
    assert.equal(result, undefined);
    assert.deepEqual(await m.list(), []);
  } else {
    assert.equal(phase, 'empty');
    assert.deepEqual(await m.list(), []);
  }
} finally {
  await client.close();
}
