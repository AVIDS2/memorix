import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authorizeRemoteDevice, issueRemoteDevice, revokeRemoteDevice } from '../../src/sdk.js';

const origin = 'https://atlas.example.invalid/team/catalog';
const otherOrigin = 'https://harbor.example.invalid/team/catalog';
const unknownOrigin = 'https://unknown.example.invalid/team/catalog';
const laptop = { accountId: 'alice', deviceId: 'laptop' };
const desktop = { accountId: 'alice', deviceId: 'desktop' };
const bob = { accountId: 'bob', deviceId: 'laptop' };
let directory: string;
let projects: Map<string, string>;
const lookup = (accountId: string, remote: string) => projects.get(`${accountId}|${remote}`) ?? null;
const issue = (device: typeof laptop, grants: { origin: string; access: 'read' | 'write' }[]) =>
  issueRemoteDevice(directory, { ...device, grants }, lookup);
const authorize = (credential: string, remote: string, access: 'read' | 'write') =>
  authorizeRemoteDevice(directory, credential, remote, access, lookup);

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'mx-device-access-'));
  projects = new Map([
    [`alice|${origin}`, 'team/catalog'],
    [`alice|${otherOrigin}`, 'other/catalog'],
    [`bob|${origin}`, 'bob/catalog'],
  ]);
});

afterEach(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));

describe('remote device access', () => {
  it('resolves account and project grants independently of agent identity', () => {
    const first = issue(laptop, [{ origin, access: 'write' }]);
    const second = issue(desktop, [{ origin, access: 'read' }, { origin: otherOrigin, access: 'write' }]);
    const separateAccount = issue(bob, [{ origin, access: 'read' }]);
    expect(authorize(first, origin, 'read')).toEqual({ ...laptop, projectId: 'team/catalog', origin, access: 'read' });
    expect(authorize(first, origin, 'write')).toEqual({ ...laptop, projectId: 'team/catalog', origin, access: 'write' });
    expect(authorize(second, origin, 'read')).toEqual({ ...desktop, projectId: 'team/catalog', origin, access: 'read' });
    expect(authorize(second, origin, 'write')).toBeNull();
    expect(authorize(first, otherOrigin, 'read')).toBeNull();
    expect(authorize(second, otherOrigin, 'write')).toEqual({ ...desktop, projectId: 'other/catalog', origin: otherOrigin, access: 'write' });
    expect(authorize(separateAccount, origin, 'read')).toEqual({ ...bob, projectId: 'bob/catalog', origin, access: 'read' });
    expect(authorize(separateAccount, origin, 'write')).toBeNull();
  });

  it('rotates and revokes one device without affecting other devices or accounts', () => {
    const first = issue(laptop, [{ origin, access: 'write' }]);
    const second = issue(desktop, [{ origin, access: 'read' }]);
    const separateAccount = issue(bob, [{ origin, access: 'read' }]);
    const rotated = issue(laptop, [{ origin: otherOrigin, access: 'read' }]);
    expect(rotated).not.toBe(first);
    expect(authorize(first, origin, 'read')).toBeNull();
    expect(authorize(rotated, origin, 'read')).toBeNull();
    expect(authorize(rotated, otherOrigin, 'read')).not.toBeNull();
    expect(revokeRemoteDevice(directory, laptop)).toBe(true);
    expect(revokeRemoteDevice(directory, laptop)).toBe(false);
    expect(authorize(rotated, otherOrigin, 'read')).toBeNull();
    expect(authorize(second, origin, 'read')).not.toBeNull();
    expect(authorize(separateAccount, origin, 'read')).not.toBeNull();
    const stored = readFileSync(join(directory, 'remote-devices.sqlite'));
    for (const credential of [first, second, separateAccount, rotated]) expect(stored.includes(credential)).toBe(false);
  });

  it('rejects unregistered grants and preserves the previous credential on failed rotation', () => {
    const first = issue(laptop, [{ origin, access: 'write' }]);
    expect(() => issue(laptop, [{ origin, access: 'read' }, { origin: unknownOrigin, access: 'read' }])).toThrow();
    expect(authorize(first, origin, 'write')).toEqual({ ...laptop, projectId: 'team/catalog', origin, access: 'write' });
    expect(authorize(first, unknownOrigin, 'read')).toBeNull();
    // A duplicate violates the grant key after replacement has begun.
    expect(() => issue(laptop, [{ origin, access: 'read' }, { origin, access: 'write' }])).toThrow();
    expect(authorize(first, origin, 'write')).not.toBeNull();
    expect(authorizeRemoteDevice(directory, first, origin, 'read', () => { throw new Error('offline'); })).toBeNull();
    expect(authorize('invalid', origin, 'read')).toBeNull();
    expect(() => issue(bob, [{ origin: otherOrigin, access: 'read' }])).toThrow();
    expect(authorize(first, origin, 'write')).not.toBeNull();
  });

  it('rechecks the project mapping before granting access after a mapping change', () => {
    const first = issue(laptop, [{ origin, access: 'write' }]);
    projects.set(`alice|${origin}`, 'replacement/catalog');
    expect(authorize(first, origin, 'read')).toBeNull();
    expect(authorize(first, origin, 'write')).toBeNull();
    const replacement = issue(laptop, [{ origin, access: 'read' }]);
    expect(authorize(replacement, origin, 'read')).toEqual({ ...laptop, projectId: 'replacement/catalog', origin, access: 'read' });
    expect(authorize(first, origin, 'read')).toBeNull();
  });
});
