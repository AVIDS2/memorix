import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMemoryClient, createWorkspaceMemoryAnchor, type MemoryClient } from '../../src/sdk.js';
import { sendDashboardHistory } from '../../src/dashboard/shared-routes.js';

describe('topic history delivery', () => {
  let root: string;
  let client: MemoryClient;
  const open = (workspaceId: string) => createMemoryClient({
    anchor: createWorkspaceMemoryAnchor({ workspaceId, rootPath: root }), dataDir: root, silent: true,
  });
  beforeEach(async () => {
    vi.stubEnv('MEMORIX_EMBEDDING', 'off');
    root = mkdtempSync(join(tmpdir(), 'memorix-history-sdk-'));
    client = await open('history-a');
  });
  afterEach(async () => {
    await client.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const edit = (value: string) => client.store({
    type: 'decision', entityName: 'dataset', title: 'Build directory',
    narrative: value, facts: [value], topicKey: 'build-directory', sourceDetail: 'explicit',
  });
  const dashboard = async (observationId: number, projectId = client.projectId) => {
    const writeHead = vi.fn();
    const end = vi.fn();
    await sendDashboardHistory({ writeHead, end } as unknown as ServerResponse, { dataDir: root, observationId, projectId });
    expect(writeHead.mock.calls[0][1]['Cache-Control']).toContain('no-store');
    return { status: writeHead.mock.calls[0][0], body: JSON.parse(end.mock.calls[0][0]) };
  };

  it('reopens the same workspace with three distinct versions and no cross-workspace disclosure', async () => {
    const { id, createdAt } = (await edit('first-zone')).observation;
    await edit('second-zone');
    await edit('current-zone');
    await client.close();
    client = await open('history-a');
    expect((await client.history(id)).map(v => v.narrative)).toEqual(['first-zone', 'second-zone', 'current-zone']);
    expect((await client.getAsOf(id, createdAt))?.narrative).toBe('first-zone');
    expect(await client.getAsOf(id, '2000-01-01T00:00:00Z')).toBeUndefined();
    expect((await client.get(id))?.narrative).toBe('current-zone');
    expect(await client.getAll()).toHaveLength(1);
    const { body, status } = await dashboard(id);
    expect(status).toBe(200);
    expect(body.previous.map((v: { narrative: string }) => v.narrative)).toEqual(['second-zone', 'first-zone']);
    expect(JSON.stringify(body)).not.toContain('build-directory');
    const missing = await dashboard(id + 1000);
    expect(missing.status).toBe(404);
    expect(await dashboard(id, 'workspace/b')).toEqual(missing);
    await client.close();
    client = await open('history-b');
    expect(await client.history(id)).toEqual([]);
    expect(await client.getAsOf(id, createdAt)).toBeUndefined();
  });

  it('limits the dashboard payload and stops delivery after withdrawal', async () => {
    const { id } = (await edit('oldest')).observation;
    for (let i = 1; i <= 21; i++) await edit('version ' + i);
    const { body } = await dashboard(id);
    expect(body.truncated).toBe(true);
    expect(body.previous).toHaveLength(20);
    expect(body.previous[0].narrative).toBe('version 20');
    expect(JSON.stringify(body)).not.toContain('oldest');
    await client.resolve([id]);
    expect((await dashboard(id)).status).toBe(404);
    expect(await client.history(id)).toEqual([]);
  });
});
