import { addressPolicy, parsePrivateNetworks } from './private-networks';

describe('parsePrivateNetworks', () => {
  it('reads a list of private ranges', () => {
    expect(parsePrivateNetworks('192.168.10.0/24, 10.0.0.5/32,fd12:3456::/48')).toEqual([
      '192.168.10.0/24',
      '10.0.0.5/32',
      'fd12:3456::/48',
    ]);
  });

  it('refuses what is malformed, and every range that is not wholly private', () => {
    for (const text of [
      '192.168.10.0',
      '192.168.10.0/33',
      '192.168.10.0/24,',
      'minio.internal/24',
      '10.0.0.0/7',
      '0.0.0.0/0',
      '::/0',
      '127.0.0.0/8',
      '169.254.169.254/32',
      '::1/128',
      'fe80::/10',
      '8.8.8.8/32',
      '10.0.0.0/08',
      '10.0.0.0/24 10.0.1.0/24',
    ])
      expect(parsePrivateNetworks(text), text).toBeUndefined();
  });
});

describe('addressPolicy', () => {
  it('accepts public addresses, and private ones only in the ranges it is given', () => {
    const none = addressPolicy([]);
    const some = addressPolicy(['192.168.10.0/24', 'fd12:3456::/48']);
    for (const policy of [none, some]) {
      expect(policy('140.82.112.33')).toBe(true);
      for (const address of ['127.0.0.1', '169.254.169.254', '::1', '192.168.11.1', 'localhost'])
        expect(policy(address), address).toBe(false);
    }
    expect(none('192.168.10.7')).toBe(false);
    expect(some('192.168.10.7')).toBe(true);
    expect(some('fd12:3456::7')).toBe(true);
    expect(some('fd12:3457::7')).toBe(false);
  });
});
