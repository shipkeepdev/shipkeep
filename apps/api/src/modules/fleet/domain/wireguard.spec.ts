import { describe, expect, it } from 'vitest';

import {
  containerAddressOf,
  containerBlockOf,
  containerPoolSetting,
  DEFAULT_CONTAINER_POOL,
  DEFAULT_WIREGUARD_POOL,
  environmentSubnetOf,
  isWireGuardPublicKey,
  nextWireGuardAddress,
  nextWireGuardRange,
  parseContainerPool,
  parseWireGuardPool,
  wireGuardAddressInRange,
} from './wireguard';

describe('the WireGuard address plan (ADR 0033)', () => {
  const pool = parseWireGuardPool(DEFAULT_WIREGUARD_POOL);

  it('reads the default pool: 256 ranges of a /24', () => {
    expect(pool).toEqual({ cidr: '10.210.0.0/16', ranges: 256 });
  });

  it('takes a private, aligned IPv4 pool of /8 to /24 only', () => {
    for (const valid of [
      '10.0.0.0/8',
      '172.16.0.0/12',
      '192.168.4.0/22',
      '100.64.0.0/10',
      '10.210.7.0/24',
    ])
      expect(parseWireGuardPool(valid), valid).toBeDefined();
    expect(parseWireGuardPool('192.168.4.0/22')?.ranges).toBe(4);
    for (const invalid of [
      '10.210.0.0/25', // smaller than one range
      '10.0.0.0/7',
      '10.210.0.1/16', // host bits set
      '8.8.0.0/16', // public
      '172.32.0.0/16',
      '10.210.0.0',
      '10.210.0.0/16 ',
      ' 10.210.0.0/16',
      '010.210.0.0/16',
      '10.210.0.0/016',
      '10.210.0.0/-1',
      '10.210.0.0/16/16',
      '10.256.0.0/16',
      'fd00::/48',
      '10.210.0.0/16\n',
      '',
      `${'1'.repeat(100)}/16`,
    ])
      expect(parseWireGuardPool(invalid), JSON.stringify(invalid)).toBeUndefined();
  });

  it('gives an organization the lowest free /24 of the pool, and nothing once it is full', () => {
    if (!pool) throw new Error('no pool');
    expect(nextWireGuardRange(pool, [])).toBe('10.210.0.0/24');
    expect(nextWireGuardRange(pool, ['10.210.0.0/24', '10.210.1.0/24'])).toBe('10.210.2.0/24');
    expect(nextWireGuardRange(pool, ['10.210.0.0/24', '10.210.2.0/24'])).toBe('10.210.1.0/24');
    // A range of another pool, set before a change of configuration, does not block this one.
    expect(nextWireGuardRange(pool, ['10.99.0.0/24'])).toBe('10.210.0.0/24');
    const all = Array.from({ length: 256 }, (_, i) => `10.210.${String(i)}.0/24`);
    expect(nextWireGuardRange(pool, all)).toBeUndefined();
  });

  // ADR 0037: the range suits the organization's first server, in both modes.
  it('gives the lowest free /24 that overlaps none of the networks the first server reports', () => {
    if (!pool) throw new Error('no pool');
    expect(nextWireGuardRange(pool, [], ['10.210.0.0/24'])).toBe('10.210.1.0/24');
    expect(nextWireGuardRange(pool, ['10.210.1.0/24'], ['10.210.0.0/24'])).toBe('10.210.2.0/24');
    expect(nextWireGuardRange(pool, [], ['10.210.0.0/23', '10.210.2.128/25'])).toBe(
      '10.210.3.0/24',
    );
    // A network around the pool, or none in it, as a LAN or a VPC elsewhere.
    expect(nextWireGuardRange(pool, [], ['192.168.1.0/24', '10.0.0.0/16', '172.17.0.0/16'])).toBe(
      '10.210.0.0/24',
    );
    expect(nextWireGuardRange(pool, [], ['10.210.0.7/32', '10.210.1.0/24'])).toBe('10.210.2.0/24');
  });

  it('gives the lowest free /24 when every one overlaps a network the server reports', () => {
    if (!pool) throw new Error('no pool');
    expect(nextWireGuardRange(pool, [], ['10.210.0.0/16'])).toBe('10.210.0.0/24');
    expect(nextWireGuardRange(pool, [], ['10.0.0.0/8'])).toBe('10.210.0.0/24');
    expect(nextWireGuardRange(pool, ['10.210.0.0/24'], ['0.0.0.0/0'])).toBe('10.210.1.0/24');
    const all = Array.from({ length: 256 }, (_, i) => `10.210.${String(i)}.0/24`);
    expect(nextWireGuardRange(pool, all, ['192.168.0.0/16'])).toBeUndefined();
  });

  // What an agent sends is read with care: an older one sends nothing, a broken or hostile one
  // anything, and none of it may choose more than the organization's own range.
  it('reads at most 64 reported networks, each an aligned IPv4 CIDR, and ignores the rest', () => {
    if (!pool) throw new Error('no pool');
    const first64 = Array.from({ length: 64 }, (_, i) => `10.210.${String(i)}.0/24`);
    expect(nextWireGuardRange(pool, [], first64)).toBe('10.210.64.0/24');
    // The 65th is not read: 10.210.64.0/24 stays free.
    expect(nextWireGuardRange(pool, [], [...first64, '10.210.64.0/24'])).toBe('10.210.64.0/24');
    for (const ignored of [
      '10.210.0.1/24', // host bits set
      '10.210.0.0/33',
      '10.210.0.0',
      ' 10.210.0.0/24',
      '010.210.0.0/24',
      '10.210.0.0/024',
      '10.210.0.0/24\n',
      'fd00::/8',
      '::ffff:10.210.0.0/120',
      '10.210.0.0/24'.repeat(1000),
      '',
    ])
      expect(nextWireGuardRange(pool, [], [ignored]), JSON.stringify(ignored.slice(0, 40))).toBe(
        '10.210.0.0/24',
      );
    const hostile: unknown[] = [42, null, { network: '10.210.0.0/24' }, ['10.210.0.0/24']];
    expect(nextWireGuardRange(pool, [], hostile as string[])).toBe('10.210.0.0/24');
    // Behind thousands of entries, a network is never read.
    const flood = Array.from({ length: 100_000 }, () => '192.168.0.0/16');
    expect(nextWireGuardRange(pool, [], [...flood, '10.210.0.0/24'])).toBe('10.210.0.0/24');
  });

  it("gives a server the lowest free host of its organization's range, never .0 or .255", () => {
    expect(nextWireGuardAddress('10.210.3.0/24', [])).toBe('10.210.3.1');
    expect(nextWireGuardAddress('10.210.3.0/24', ['10.210.3.1', '10.210.3.2'])).toBe('10.210.3.3');
    expect(nextWireGuardAddress('10.210.3.0/24', ['10.210.3.2'])).toBe('10.210.3.1');
    const all = Array.from({ length: 254 }, (_, i) => `10.210.3.${String(i + 1)}`);
    expect(nextWireGuardAddress('10.210.3.0/24', all)).toBeUndefined();
    for (const invalid of ['10.210.3.0/25', '10.210.3.1/24', 'garbage', '10.210.3.0/24 '])
      expect(() => nextWireGuardAddress(invalid, []), invalid).toThrow();
  });

  it('places an address inside its range only', () => {
    expect(wireGuardAddressInRange('10.210.3.7', '10.210.3.0/24')).toBe(true);
    for (const address of [
      '10.210.4.7',
      '10.210.3.0',
      '10.210.3.255',
      '10.210.3.07',
      '::1',
      '10.210.3.7/32',
      '',
    ])
      expect(wireGuardAddressInRange(address, '10.210.3.0/24'), address).toBe(false);
  });

  it('takes a public key of exactly 32 bytes in canonical base64', () => {
    const key = Buffer.alloc(32, 7).toString('base64');
    expect(isWireGuardPublicKey(key)).toBe(true);
    for (const invalid of [
      Buffer.alloc(31, 7).toString('base64'),
      Buffer.alloc(33, 7).toString('base64'),
      key.replace('=', ''),
      `${key} `,
      ` ${key}`,
      key.replace(/.$/, 'A'), // not the canonical encoding of 32 bytes
      Buffer.alloc(32, 255).toString('base64url'),
      `${key}\n`,
      '',
      'x'.repeat(4096),
    ])
      expect(isWireGuardPublicKey(invalid), JSON.stringify(invalid.slice(0, 50))).toBe(false);
    expect(isWireGuardPublicKey(42)).toBe(false);
  });
});

describe('the container pool (ADR 0034)', () => {
  const mesh = parseWireGuardPool(DEFAULT_WIREGUARD_POOL);
  if (!mesh) throw new Error('no WireGuard pool');

  it('takes a private, aligned IPv4 /13 apart from the WireGuard pool, as the agent does', () => {
    expect(parseContainerPool(DEFAULT_CONTAINER_POOL, mesh)).toBe('10.216.0.0/13');
    for (const valid of ['10.0.0.0/13', '172.16.0.0/13', '172.24.0.0/13', '100.64.0.0/13'])
      expect(parseContainerPool(valid, mesh), valid).toBe(valid);
    for (const invalid of [
      '10.216.0.0/12', // the agent takes a /13 only
      '10.216.0.0/14',
      '10.217.0.0/13', // not aligned
      '10.208.0.0/13', // holds the WireGuard pool, 10.210.0.0/16
      '8.8.0.0/13', // public
      '172.32.0.0/13',
      '192.168.0.0/13', // larger than 192.168.0.0/16
      '010.216.0.0/13',
      ' 10.216.0.0/13',
      '10.216.0.0',
      '',
    ])
      expect(parseContainerPool(invalid, mesh), invalid).toBeUndefined();
    // A WireGuard pool that holds the container pool is refused too.
    const wide = parseWireGuardPool('10.0.0.0/8');
    if (!wide) throw new Error('no wide pool');
    expect(parseContainerPool(DEFAULT_CONTAINER_POOL, wide)).toBeUndefined();
    expect(parseContainerPool('172.16.0.0/13', wide)).toBe('172.16.0.0/13');
  });

  it('takes the default when unset or empty, and keeps the private network off when it does not fit', () => {
    for (const unset of [undefined, ''])
      expect(containerPoolSetting(unset, mesh)).toEqual({ kind: 'pool', pool: '10.216.0.0/13' });
    expect(containerPoolSetting('172.16.0.0/13', mesh)).toEqual({
      kind: 'pool',
      pool: '172.16.0.0/13',
    });
    expect(containerPoolSetting('off', mesh)).toEqual({ kind: 'off', chosen: true });
    // An installation of before ADR 0034 whose WireGuard pool holds the default: the control
    // plane still starts, without a pool, and suggests one that fits.
    for (const [text, suggestion] of [
      ['10.0.0.0/8', '100.64.0.0/13'],
      ['10.208.0.0/12', '10.224.0.0/13'],
      ['10.216.0.0/16', '10.224.0.0/13'],
    ] as const) {
      const wireGuard = parseWireGuardPool(text);
      if (!wireGuard) throw new Error(text);
      expect(containerPoolSetting(undefined, wireGuard), text).toEqual({ kind: 'off', suggestion });
    }
    // A value set that the agent would refuse stops the control plane, with a pool that fits.
    const shared = parseWireGuardPool('172.16.0.0/12');
    if (!shared) throw new Error('no pool');
    expect(containerPoolSetting('172.16.0.0/13', shared)).toEqual({
      kind: 'invalid',
      suggestion: '10.216.0.0/13',
    });
    expect(containerPoolSetting('10.216.0.0/16', mesh)).toEqual({
      kind: 'invalid',
      suggestion: '10.216.0.0/13',
    });
  });

  // Docker puts its default bridge (172.17.0.0/16) and networks (172.18 to 172.31) in 172.16.0.0/12.
  it('never suggests a pool where Docker puts its own networks, and always one that fits', () => {
    for (const text of [
      '10.0.0.0/8',
      '10.216.0.0/16',
      '10.128.0.0/9',
      '100.64.0.0/10',
      '192.168.0.0/16',
    ]) {
      const wireGuard = parseWireGuardPool(text);
      if (!wireGuard) throw new Error(text);
      const setting = containerPoolSetting('8.8.0.0/13', wireGuard);
      if (setting.kind !== 'invalid') throw new Error(`${text}: not refused`);
      expect(parseContainerPool(setting.suggestion, wireGuard), text).toBe(setting.suggestion);
      expect(setting.suggestion.startsWith('172.'), text).toBe(false);
    }
  });

  it("numbers a server's block by its host, as the agent derives it", () => {
    for (const [address, block] of [
      ['10.210.0.1', '10.216.8.0/21'],
      ['10.210.0.2', '10.216.16.0/21'],
      ['10.210.3.7', '10.216.56.0/21'],
      ['10.210.0.254', '10.223.240.0/21'],
    ] as const)
      expect(containerBlockOf(DEFAULT_CONTAINER_POOL, address), address).toBe(block);
    expect(() => containerBlockOf('10.216.0.0/16', '10.210.0.1')).toThrow();
    expect(() => containerBlockOf(DEFAULT_CONTAINER_POOL, 'not an address')).toThrow();
  });
});

describe("an environment's subnet and its containers' addresses (ADR 0034)", () => {
  it('numbers the 64 /27s of a block from 0, and the hosts of a /27 from .2 to .30', () => {
    expect(environmentSubnetOf('10.216.8.0/21', 0)).toBe('10.216.8.0/27');
    expect(environmentSubnetOf('10.216.8.0/21', 1)).toBe('10.216.8.32/27');
    expect(environmentSubnetOf('10.216.56.0/21', 63)).toBe('10.216.63.224/27');
    expect(containerAddressOf('10.216.8.0/27', 2)).toBe('10.216.8.2');
    expect(containerAddressOf('10.216.63.224/27', 30)).toBe('10.216.63.254');
  });

  it('refuses an index, a host, a block or a subnet outside the plan', () => {
    for (const index of [-1, 64, 1.5, Number.NaN])
      expect(() => environmentSubnetOf('10.216.8.0/21', index), String(index)).toThrow();
    for (const block of ['10.216.8.0/20', '10.216.8.0/27', 'nonsense'])
      expect(() => environmentSubnetOf(block, 0), block).toThrow();
    for (const host of [0, 1, 31, 2.5])
      expect(() => containerAddressOf('10.216.8.0/27', host), String(host)).toThrow();
    for (const subnet of ['10.216.8.0/26', '10.216.8.32/21', 'nonsense'])
      expect(() => containerAddressOf(subnet, 2), subnet).toThrow();
  });
});
