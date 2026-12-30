import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { authorizeRemoteDevice, issueRemoteDevice, revokeRemoteDevice } from '../../src/sdk.js';

it('rejects a grant revoked while resolving its project', () => {
  const directory = mkdtempSync(join(tmpdir(), 'mx-revoke-'));
  try {
    const device = { accountId: 'acct', deviceId: 'laptop' };
    const origin = 'https://example.invalid/team/library';
    const lookup = () => 'legacy/library';
    const credential = issueRemoteDevice(directory, {
      ...device, grants: [{ origin, access: 'write' }],
    }, lookup);
    let revoked = false;
    const result = authorizeRemoteDevice(directory, credential, origin, 'write', () => {
      revoked = revokeRemoteDevice(directory, device);
      return lookup();
    });
    expect(revoked).toBe(true);
    expect(result).toBeNull();
    expect(authorizeRemoteDevice(directory, credential, origin, 'read', lookup)).toBeNull();
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  }
});
