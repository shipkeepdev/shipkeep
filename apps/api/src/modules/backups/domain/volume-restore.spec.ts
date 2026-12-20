import type { ShipkeepConfig } from '@shipkeep/config-schema';
import { describe, expect, it } from 'vitest';

import type { StoredVolume } from '../../deployments/domain/volumes';

import { beside, restoringServer } from './volume-restore';

const config = {
  version: 1,
  name: 'files',
  volumes: [
    { name: 'data', path: '/data' },
    { name: 'cache', path: '/cache' },
  ],
} as ShipkeepConfig;
const volume = (name: string, over: Partial<StoredVolume> = {}): StoredVolume => ({
  id: name,
  name,
  dockerName: `sk-vol-${name}`,
  sizeBytes: 1,
  usedBytes: null,
  measuredAt: null,
  nodeId: 'n1',
  serverName: 'edge-a',
  serverRemoved: false,
  detachedAt: null,
  madeAt: new Date(0),
  removal: null,
  ...over,
});
const STORED = [volume('data'), volume('cache'), volume('data-20261219-2', { nodeId: 'n9' })];
const from = (...names: string[]) => names.map((name) => ({ name, backupId: `b-${name}` }));
const code = (work: () => unknown) => {
  try {
    work();
  } catch (error: unknown) {
    return (error as { code: string }).code;
  }
  return 'accepted';
};

describe('the server of a restore in place', () => {
  it('is the one of the data, unless another one gets all of it', () => {
    expect(restoringServer(config, STORED, { volumes: from('data') })).toBe('n1');
    expect(restoringServer(config, STORED, { volumes: from('data'), serverId: 'n1' })).toBe('n1');
    expect(
      restoringServer(config, STORED, { volumes: from('data', 'cache'), serverId: 'n2' }),
    ).toBe('n2');
    // One that the release names and nobody ever made leaves nothing behind.
    const [data] = STORED;
    expect(restoringServer(config, [data], { volumes: from('data'), serverId: 'n2' })).toBe('n2');
    // An older data set is no part of it, wherever it is.
    expect(() =>
      restoringServer(config, STORED, { volumes: from('cache'), serverId: 'n2' }),
    ).toThrow(expect.objectContaining({ details: { volumes: ['data'] } }));
  });

  it('has to be chosen once theirs was removed, and gets every volume', () => {
    const lost = STORED.map((each) => ({ ...each, serverRemoved: true }));
    const all = from('data', 'cache');
    expect(code(() => restoringServer(config, lost, { volumes: all }))).toBe(
      'restore_needs_server',
    );
    expect(code(() => restoringServer(config, [], { volumes: all }))).toBe('restore_needs_server');
    expect(restoringServer(config, lost, { volumes: all, serverId: 'n2' })).toBe('n2');
    expect(
      code(() => restoringServer(config, lost, { volumes: from('data'), serverId: 'n2' })),
    ).toBe('volumes_left_behind');
  });

  it('refuses a volume the release does not name, or names twice', () => {
    const restore = (...names: string[]) =>
      code(() => restoringServer(config, STORED, { volumes: from(...names) }));
    expect(restore('uploads')).toBe('volume_not_in_release');
    expect(restore('data-20261219-2')).toBe('volume_not_in_release');
    expect(restore('data', 'data')).toBe('volume_named_twice');
    expect(
      code(() => restoringServer({ version: 1, name: 'x' }, [], { volumes: from('data') })),
    ).toBe('volume_not_in_release');
  });

  it('keeps what it restores under a name that no configuration has, and the table takes', () => {
    const id = '0190f5a8-7b1c-7e2d-8f3a-0123456789ab';
    for (const length of [1, 3, 20, 33, 40]) {
      const name = beside('a'.repeat(length), id);
      // Longer than the 40 characters a configuration gives a volume, and no longer than the table.
      expect(name.length, String(length)).toBeGreaterThan(40);
      expect(name.length, String(length)).toBeLessThanOrEqual(63);
      expect(name).toMatch(/^[a-z][a-z0-9-]{1,61}[a-z0-9]$/);
      expect(name.startsWith(`${'a'.repeat(length)}-restored-`)).toBe(true);
    }
    // From the random end of the id, never its time.
    expect(beside('a'.repeat(40), id)).toBe(`${'a'.repeat(40)}-restored-a0123456789ab`);
  });
});
