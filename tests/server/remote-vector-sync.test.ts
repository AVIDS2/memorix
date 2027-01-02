import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initializeVectorSync, processVectorChange } from '../../src/server/remote-vector-sync.js';

const databases: DatabaseSync[] = [];

function database() {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE observations (
      id INTEGER PRIMARY KEY, projectId TEXT NOT NULL, title TEXT, narrative TEXT,
      facts TEXT DEFAULT '[]', status TEXT DEFAULT 'active', visibility TEXT DEFAULT 'project',
      sharedWithAgentIds TEXT, admissionState TEXT, valueCategory TEXT, validFrom TEXT,
      validUntil TEXT, topicKey TEXT, entityName TEXT, supersededBy INTEGER
    );
  `);
  return db;
}

function insert(db: DatabaseSync, id: number, project = 'a') {
  db.prepare('INSERT INTO observations (id, projectId, title) VALUES (?, ?, ?)').run(id, project, `title ${id}`);
}

function io() {
  return { embed: vi.fn(async (_text: string) => [0.1, 0.2]), publish: vi.fn(async (_id: number, _vector: number[] | null) => {}) };
}

afterEach(() => { for (const db of databases.splice(0)) db.close(); });

describe('remote vector synchronization', () => {
  it('does not enqueue historical rows and rejects a different configuration', async () => {
    const db = database();
    insert(db, 1);
    initializeVectorSync(db, 'model', 2);
    initializeVectorSync(db, 'model', 2);
    expect(await processVectorChange(db, 'a', io())).toBe('idle');
    expect(() => initializeVectorSync(db, 'other', 2)).toThrow();
    expect(() => initializeVectorSync(db, 'model', 3)).toThrow();
  });

  it('ignores no-op and unrelated updates and rolls back changes with their transaction', async () => {
    const db = database();
    insert(db, 1);
    initializeVectorSync(db, 'model', 2);
    db.exec("UPDATE observations SET title=title, validUntil=validUntil, entityName='other', topicKey='other/topic' WHERE id=1");
    expect(await processVectorChange(db, 'a', io())).toBe('idle');
    db.exec("BEGIN; UPDATE observations SET title = 'rolled back' WHERE id = 1; ROLLBACK");
    expect(await processVectorChange(db, 'a', io())).toBe('idle');
  });

  it('coalesces changes and processes only the requested project', async () => {
    const db = database();
    initializeVectorSync(db, 'model', 2);
    insert(db, 1, 'a');
    insert(db, 2, 'b');
    db.exec("UPDATE observations SET title = 'latest' WHERE id = 1");
    const calls = io();
    expect(await processVectorChange(db, 'b', calls)).toBe('published');
    expect(calls.publish).toHaveBeenCalledWith(2, [0.1, 0.2]);
    expect(await processVectorChange(db, 'b', calls)).toBe('idle');
    expect(await processVectorChange(db, 'a', calls)).toBe('published');
    expect(calls.embed).toHaveBeenCalledTimes(2);
    expect(calls.embed).toHaveBeenLastCalledWith('latest ');
    expect(await processVectorChange(db, 'a', calls)).toBe('idle');
  });

  it('keeps a ready vector after publish fails and retries without embedding again', async () => {
    const db = database();
    initializeVectorSync(db, 'model', 2);
    insert(db, 1);
    const calls = io();
    calls.publish.mockRejectedValueOnce(new Error('publish failed'));
    await expect(processVectorChange(db, 'a', calls)).rejects.toThrow('publish failed');
    expect(db.prepare('SELECT phase FROM remote_vector_dirty WHERE observation_id = 1').get()).toMatchObject({ phase: 'ready' });
    expect(await processVectorChange(db, 'a', calls)).toBe('published');
    expect(calls.embed).toHaveBeenCalledTimes(1);
  });

  it('leaves a failed embedding in sending without automatically retrying', async () => {
    const db = database();
    initializeVectorSync(db, 'model', 2);
    insert(db, 1);
    const calls = io();
    calls.embed.mockRejectedValueOnce(new Error('network failed'));
    await expect(processVectorChange(db, 'a', calls)).rejects.toThrow('network failed');
    expect(db.prepare('SELECT phase FROM remote_vector_dirty WHERE observation_id = 1').get()).toMatchObject({ phase: 'sending' });
    expect(await processVectorChange(db, 'a', calls)).toBe('idle');
    expect(calls.embed).toHaveBeenCalledTimes(1);
    expect(calls.publish).not.toHaveBeenCalled();
  });

  it('does not publish a stale vector when the row changes during embedding', async () => {
    const db = database();
    initializeVectorSync(db, 'model', 2);
    insert(db, 1);
    const calls = io();
    calls.embed.mockImplementationOnce(async () => {
      db.exec("UPDATE observations SET title = 'new title' WHERE id = 1");
      return [0.1, 0.2];
    });
    expect(await processVectorChange(db, 'a', calls)).toBe('superseded');
    expect(calls.publish).not.toHaveBeenCalled();
    expect(await processVectorChange(db, 'a', calls)).toBe('published');
  });

  it('adopts only pre-existing edit markers, never unrelated history', async () => {
    const db = database();
    insert(db, 5, 'alpha');
    insert(db, 6, 'alpha');
    db.exec("INSERT INTO meta VALUES ('vector-edit:' || hex('alpha') || ':6', 'edited')");
    initializeVectorSync(db, 'model', 2);
    const calls = io();
    expect(await processVectorChange(db, 'alpha', calls)).toBe('published');
    expect(calls.publish).toHaveBeenCalledWith(6, [0.1, 0.2]);
    expect(await processVectorChange(db, 'alpha', calls)).toBe('idle');
    expect(db.prepare("SELECT * FROM meta WHERE key LIKE 'vector-edit:%'").get()).toBeUndefined();
  });

  it('keeps an uncertain request blocked through edits and retries only the selected ID', async () => {
    const db = database();
    initializeVectorSync(db, 'model', 2);
    insert(db, 1);
    const calls = io();
    calls.embed.mockImplementationOnce(async () => {
      db.exec("UPDATE observations SET title='new' WHERE id=1");
      throw new Error('lost response');
    });
    await expect(processVectorChange(db, 'a', calls)).rejects.toThrow('lost response');
    expect(await processVectorChange(db, 'a', calls)).toBe('idle');
    expect(calls.embed).toHaveBeenCalledTimes(1);
    insert(db, 2);
    await expect(processVectorChange(db, 'a', calls, 2)).rejects.toThrow('uncertain');
    expect(await processVectorChange(db, 'a', calls, 1)).toBe('published');
    expect(calls.embed).toHaveBeenLastCalledWith('new ');
    expect(calls.publish).toHaveBeenCalledWith(1, [0.1, 0.2]);
  });

  it('leaves a concurrent removal dirty until the published vector is removed', async () => {
    const db = database();
    initializeVectorSync(db, 'model', 2);
    insert(db, 1);
    const calls = io();
    calls.publish.mockImplementationOnce(async () => {
      db.exec("UPDATE observations SET visibility='private' WHERE id=1");
    });
    expect(await processVectorChange(db, 'a', calls)).toBe('superseded');
    expect(await processVectorChange(db, 'a', calls)).toBe('removed');
    expect(calls.publish).toHaveBeenLastCalledWith(1, null);
    expect(calls.embed).toHaveBeenCalledTimes(1);
  });

  it.each(['archive', 'delete', 'invisible'])('removes %s rows without embedding', async (change) => {
    const db = database();
    insert(db, 1);
    initializeVectorSync(db, 'model', 2);
    if (change === 'archive') db.exec("UPDATE observations SET status = 'archived' WHERE id = 1");
    else if (change === 'delete') db.exec('DELETE FROM observations WHERE id = 1');
    else db.exec("UPDATE observations SET visibility = 'private' WHERE id = 1");
    const calls = io();
    expect(await processVectorChange(db, 'a', calls)).toBe('removed');
    expect(calls.embed).not.toHaveBeenCalled();
    expect(calls.publish).toHaveBeenCalledWith(1, null);
  });
});
