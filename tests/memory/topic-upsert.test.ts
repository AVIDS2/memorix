/**
 * Topic Key Upsert Tests
 *
 * Tests that memorix_store with topicKey updates existing observations
 * instead of creating duplicates. Inspired by Engram's topic_key upsert.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/embedding/provider.js', () => ({
  getEmbeddingProvider: async () => null,
  isVectorSearchAvailable: async () => false,
  isEmbeddingExplicitlyDisabled: () => true,
  resetProvider: () => {},
}));

import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { storeObservation, initObservations, getObservation, getObservationCount, suggestTopicKey } from '../../src/memory/observations.js';
import { getObservationStore } from '../../src/store/obs-store.js';
import * as oramaStore from '../../src/store/orama-store.js';
import { resetDb, searchObservations } from '../../src/store/orama-store.js';
import { getDatabase } from '../../src/store/sqlite-db.js';

let testDir: string;
const PROJECT_ID = 'test/topic-upsert';

beforeEach(async () => {
  testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'memorix-upsert-'));
  await resetDb();
  await initObservations(testDir);
});

describe('Topic Key Upsert', () => {
  it('keeps exact reads scoped, current and independent of search ranking', async () => {
    const { readTopicDetail } = await import('../../src/memory/topic-detail.js');
    const projectId = PROJECT_ID;
    const reader = { projectId, agentId: 'owner' };
    const topicKey = 'env/工作目录';
    const { observation } = await storeObservation({
      projectId, topicKey, title: '工作目录', type: 'decision', entityName: 'shell',
      narrative: 'Use a separate scratch volume', visibility: 'personal', createdByAgentId: 'owner',
    });
    const store = getObservationStore();
    const all = vi.spyOn(store, 'loadAll');
    expect(await readTopicDetail(projectId, topicKey, { projectId })).toBeUndefined();
    expect(await readTopicDetail(projectId, topicKey, { ...reader, projectId: 'elsewhere' })).toBeUndefined();
    expect((await readTopicDetail(projectId, topicKey, reader))?.document.narrative).toContain('scratch volume');
    for (const patch of [{ status: 'archived' as const }, { validUntil: '2000-01-01' }, { validFrom: '2999-01-01' }]) {
      await store.insert({ ...observation, ...patch });
      expect(await readTopicDetail(projectId, topicKey, reader)).toBeUndefined();
    }
    expect(all).not.toHaveBeenCalled();
  });

  it('never derives a reusable topic from credential text', () => {
    expect(suggestTopicKey('decision', 'LAB_PASSWORD=sampleSensitiveValue')).toBe('');
  });

  it('stores a new topic without loading all persisted observations', async () => {
    const store = getObservationStore();
    const rawLoadAll = vi.spyOn(store as any, 'rawLoadAll');

    await storeObservation({
      entityName: 'runtime',
      type: 'decision',
      title: 'Keep normal writes targeted',
      narrative: 'A new observation should not rewrite the whole SQLite table.',
      topicKey: 'runtime/targeted-write',
      projectId: PROJECT_ID,
    });

    expect(rawLoadAll).not.toHaveBeenCalled();
  });

  it('should create new observation when topicKey is new', async () => {
    const { observation, upserted } = await storeObservation({
      entityName: 'auth',
      type: 'decision',
      title: 'Use JWT for auth',
      narrative: 'Initial decision to use JWT',
      topicKey: 'decision/jwt-auth',
      projectId: PROJECT_ID,
    });

    expect(upserted).toBe(false);
    expect(observation.topicKey).toBe('decision/jwt-auth');
    expect(observation.revisionCount).toBe(1);
    expect(getObservationCount()).toBe(1);
  });

  it('should upsert existing observation with same topicKey', async () => {
    // First store
    const { observation: first } = await storeObservation({
      entityName: 'auth',
      type: 'decision',
      title: 'Use JWT for auth',
      narrative: 'Initial decision to use JWT',
      topicKey: 'decision/jwt-auth',
      projectId: PROJECT_ID,
    });

    // Second store with same topicKey — should upsert
    const { observation: second, upserted } = await storeObservation({
      entityName: 'auth',
      type: 'decision',
      title: 'Use JWT for auth (updated)',
      narrative: 'Updated decision: use JWT with refresh tokens',
      topicKey: 'decision/jwt-auth',
      projectId: PROJECT_ID,
    });

    expect(upserted).toBe(true);
    expect(second.id).toBe(first.id); // same ID preserved
    expect(second.title).toBe('Use JWT for auth (updated)');
    expect(second.narrative).toContain('refresh tokens');
    expect(second.revisionCount).toBe(2);
    expect(second.updatedAt).toBeTruthy();
    expect(getObservationCount()).toBe(1); // no duplicate created
  });

  it('keeps the previous index entry when the canonical update fails', async () => {
    await storeObservation({
      entityName: 'auth', type: 'decision', title: 'Original JWT decision',
      narrative: 'Initial auth policy', topicKey: 'decision/jwt-auth', projectId: PROJECT_ID,
    });
    const db = getDatabase(testDir);
    db.exec("CREATE TRIGGER reject_topic_update BEFORE UPDATE ON observations BEGIN SELECT RAISE(ABORT, 'blocked update'); END");

    await expect(storeObservation({
      entityName: 'auth', type: 'decision', title: 'Revised JWT decision',
      narrative: 'Changed auth policy', topicKey: 'decision/jwt-auth', projectId: PROJECT_ID,
    })).rejects.toThrow('blocked update');

    expect((await searchObservations({ query: 'Original JWT decision', projectId: PROJECT_ID })).map((entry) => entry.title))
      .toContain('Original JWT decision');
    expect((await searchObservations({ query: 'Revised JWT decision', projectId: PROJECT_ID })).map((entry) => entry.title))
      .not.toContain('Revised JWT decision');
  });

  it('rolls back a topic update when its derived claim job cannot be queued', async () => {
    const { observation } = await storeObservation({
      entityName: 'auth', type: 'decision', title: 'Original auth policy',
      narrative: 'Use local verification', topicKey: 'decision/auth-policy', projectId: PROJECT_ID,
    });
    const db = getDatabase(testDir);
    db.exec("CREATE TRIGGER reject_claim_job BEFORE INSERT ON maintenance_jobs WHEN NEW.kind = 'claim-derive' BEGIN SELECT RAISE(ABORT, 'blocked claim job'); END");

    await expect(storeObservation({
      entityName: 'auth', type: 'decision', title: 'Changed auth policy',
      narrative: 'Changed local verification', topicKey: 'decision/auth-policy',
      projectId: PROJECT_ID, sourceDetail: 'explicit',
    })).rejects.toThrow('blocked claim job');

    expect((await getObservationStore().getById(observation.id))?.title).toBe('Original auth policy');
    expect(getObservation(observation.id, PROJECT_ID)?.title).toBe('Original auth policy');
    expect((await searchObservations({ query: 'Original auth policy', projectId: PROJECT_ID })).map((entry) => entry.title))
      .toContain('Original auth policy');
  });

  it('rolls back a topic update when its linked persistence callback fails', async () => {
    const { observation } = await storeObservation({
      entityName: 'auth', type: 'decision', title: 'Original linked policy',
      narrative: 'Keep the existing link', topicKey: 'decision/linked-policy', projectId: PROJECT_ID,
    });
    await expect(storeObservation({
      entityName: 'auth', type: 'decision', title: 'Uncommitted linked policy',
      narrative: 'Must not survive', topicKey: 'decision/linked-policy', projectId: PROJECT_ID,
      onPersisted: () => { throw new Error('linked record failed'); },
    })).rejects.toThrow('linked record failed');

    expect((await getObservationStore().getById(observation.id))?.title).toBe('Original linked policy');
    expect(getObservation(observation.id, PROJECT_ID)?.title).toBe('Original linked policy');
    expect((await searchObservations({ query: 'Original linked policy', projectId: PROJECT_ID })).map((entry) => entry.title))
      .toContain('Original linked policy');
  });

  it('repairs a transient projection failure after the canonical update commits', async () => {
    await storeObservation({
      entityName: 'auth', type: 'decision', title: 'Original indexed policy',
      narrative: 'Initial index content', topicKey: 'decision/index-retry', projectId: PROJECT_ID,
    });
    const insert = vi.spyOn(oramaStore, 'insertObservation').mockRejectedValueOnce(new Error('transient index failure'));
    try {
      const { observation } = await storeObservation({
        entityName: 'auth', type: 'decision', title: 'Revised indexed policy',
        narrative: 'Updated index content', topicKey: 'decision/index-retry', projectId: PROJECT_ID,
      });
      expect((await getObservationStore().getById(observation.id))?.title).toBe('Revised indexed policy');
      expect((await searchObservations({ query: 'Revised indexed policy', projectId: PROJECT_ID })).map((entry) => entry.title))
        .toContain('Revised indexed policy');
    } finally {
      insert.mockRestore();
    }
  });

  it('serializes concurrent writes for the same new topicKey', async () => {
    const input = {
      entityName: 'runtime',
      type: 'decision' as const,
      narrative: 'Only one canonical runtime decision should remain.',
      topicKey: 'runtime/concurrent-topic',
      projectId: PROJECT_ID,
    };

    const [first, second] = await Promise.all([
      storeObservation({ ...input, title: 'Runtime decision v1' }),
      storeObservation({ ...input, title: 'Runtime decision v2' }),
    ]);

    expect(first.observation.id).toBe(second.observation.id);
    expect([first.upserted, second.upserted].filter(Boolean)).toHaveLength(1);
    expect(getObservationCount()).toBe(1);
    expect(getObservation(first.observation.id, PROJECT_ID)?.revisionCount).toBe(2);
  });

  it('should increment revisionCount on each upsert', async () => {
    const topicKey = 'architecture/data-model';

    await storeObservation({
      entityName: 'data',
      type: 'decision',
      title: 'Data model v1',
      narrative: 'Version 1',
      topicKey,
      projectId: PROJECT_ID,
    });

    await storeObservation({
      entityName: 'data',
      type: 'decision',
      title: 'Data model v2',
      narrative: 'Version 2',
      topicKey,
      projectId: PROJECT_ID,
    });

    const { observation } = await storeObservation({
      entityName: 'data',
      type: 'decision',
      title: 'Data model v3',
      narrative: 'Version 3',
      topicKey,
      projectId: PROJECT_ID,
    });

    expect(observation.revisionCount).toBe(3);
    expect(observation.title).toBe('Data model v3');
    expect(getObservationCount()).toBe(1);
  });

  it('should not upsert across different projects', async () => {
    await storeObservation({
      entityName: 'config',
      type: 'decision',
      title: 'Port 3000',
      narrative: 'Use port 3000',
      topicKey: 'config/port',
      projectId: 'project-a',
    });

    const { upserted } = await storeObservation({
      entityName: 'config',
      type: 'decision',
      title: 'Port 4000',
      narrative: 'Use port 4000',
      topicKey: 'config/port',
      projectId: 'project-b',
    });

    expect(upserted).toBe(false);
    expect(getObservationCount()).toBe(2);
  });

  it('should create new observation when no topicKey provided', async () => {
    await storeObservation({
      entityName: 'misc',
      type: 'discovery',
      title: 'Finding A',
      narrative: 'First finding',
      projectId: PROJECT_ID,
    });

    await storeObservation({
      entityName: 'misc',
      type: 'discovery',
      title: 'Finding A',
      narrative: 'Duplicate title but no topicKey',
      projectId: PROJECT_ID,
    });

    expect(getObservationCount()).toBe(2); // both created
  });

  it('should preserve createdAt on upsert', async () => {
    const { observation: first } = await storeObservation({
      entityName: 'auth',
      type: 'decision',
      title: 'Auth v1',
      narrative: 'First version',
      topicKey: 'decision/auth',
      projectId: PROJECT_ID,
    });

    // Small delay to ensure different timestamps
    await new Promise(r => setTimeout(r, 10));

    const { observation: second } = await storeObservation({
      entityName: 'auth',
      type: 'decision',
      title: 'Auth v2',
      narrative: 'Second version',
      topicKey: 'decision/auth',
      projectId: PROJECT_ID,
    });

    expect(second.createdAt).toBe(first.createdAt); // original timestamp preserved
    expect(second.updatedAt).not.toBe(first.createdAt); // updatedAt is different
  });
});

describe('suggestTopicKey', () => {
  it('should generate architecture/* key for architecture type', () => {
    const key = suggestTopicKey('architecture', 'Auth module design');
    expect(key).toBe('architecture/auth-module-design');
  });

  it('should generate bug/* key for bugfix type', () => {
    const key = suggestTopicKey('bugfix', 'Fixed timeout in API gateway');
    expect(key).toBe('bug/fixed-timeout-in-api-gateway');
  });

  it('should generate decision/* key for decision type', () => {
    const key = suggestTopicKey('decision', 'Choose PostgreSQL over MySQL');
    expect(key).toBe('decision/choose-postgresql-over-mysql');
  });

  it('should generate discovery/* key for discovery type', () => {
    const key = suggestTopicKey('discovery', 'Found memory leak');
    expect(key).toBe('discovery/found-memory-leak');
  });

  it('should generate general/* key for unknown type', () => {
    const key = suggestTopicKey('random', 'Some observation');
    expect(key).toBe('general/some-observation');
  });

  it('should handle CJK characters in title', () => {
    const key = suggestTopicKey('decision', '选择JWT认证方案');
    expect(key).toMatch(/^decision\//);
    expect(key).toContain('选择');
  });

  it.each([
    ['Korean', 'API 인증 방식', 'API 배포 순서'],
    ['Japanese', 'API エラーのログ', 'API キャッシュ'],
    ['Russian', 'API авторизация', 'API порядок релиза'],
    ['Hindi, differing only in a vowel sign', 'API दिन', 'API दान'],
    ['Thai, differing only in a tone mark', 'API ไม่', 'API ไม้'],
  ])('should give different %s titles different keys', (_language, first, second) => {
    expect(suggestTopicKey('decision', first)).not.toBe(suggestTopicKey('decision', second));
  });

  it('should keep both memories when non-Latin titles share a Latin word', async () => {
    for (const title of ['API 인증 방식', 'API 배포 순서']) {
      const { upserted } = await storeObservation({
        entityName: 'api',
        type: 'decision',
        title,
        narrative: title,
        topicKey: suggestTopicKey('decision', title),
        projectId: PROJECT_ID,
      });
      expect(upserted).toBe(false);
    }
    expect(getObservationCount()).toBe(2);
  });

  it.each(['API 인증 방식', 'Café menu'])('should give composed and decomposed "%s" the same key', (title) => {
    const key = suggestTopicKey('decision', title.normalize('NFC'));
    expect(key).toBe(`decision/${title.toLowerCase().replace(/ /g, '-')}`);
    expect(suggestTopicKey('decision', title.normalize('NFD'))).toBe(key);
  });

  it('should leave no trace of emoji or variation selectors in the key', () => {
    expect(suggestTopicKey('decision', '\u26a0\ufe0f API auth')).toBe('decision/api-auth');
    expect(suggestTopicKey('decision', '1\ufe0f\u20e3 First step')).toBe('decision/1-first-step');
    expect(suggestTopicKey('decision', '葛\u{e0100}城 API')).toBe('decision/葛城-api');
  });

  it('should return empty string for empty title', () => {
    const key = suggestTopicKey('decision', '');
    expect(key).toBe('');
  });

  it('should truncate long titles to 60 chars', () => {
    const longTitle = 'a'.repeat(100);
    const key = suggestTopicKey('decision', longTitle);
    // family/ + max 60 chars
    expect(key.length).toBeLessThanOrEqual('decision/'.length + 60);
  });

  it('should not cut a surrogate pair in half when truncating', () => {
    const key = suggestTopicKey('decision', `${'a'.repeat(59)}\u{20bb7}\u{20bb7}`);
    expect(key).toBe(`decision/${'a'.repeat(59)}\u{20bb7}`);
  });
});
