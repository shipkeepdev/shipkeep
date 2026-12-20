import { describe, expect, it } from 'vitest';

import {
  lowestFree,
  serverNetwork,
  type ServerNetwork,
  withAddressesTaken,
} from './private-addresses';

describe('the lowest free value (ADR 0034)', () => {
  it('takes the lowest value of the range that nothing holds', () => {
    expect(lowestFree([], 0, 63)).toBe(0);
    expect(lowestFree([0, 1, 3], 0, 63)).toBe(2);
    expect(lowestFree([2, 3, 2], 2, 30)).toBe(4);
    // A value outside the range holds nothing.
    expect(lowestFree([1, 31, 99], 2, 30)).toBe(2);
  });

  it('gives nothing when every value is held', () => {
    expect(
      lowestFree(
        Array.from({ length: 64 }, (_, index) => index),
        0,
        63,
      ),
    ).toBeUndefined();
    expect(
      lowestFree(
        Array.from({ length: 29 }, (_, index) => index + 2),
        2,
        30,
      ),
    ).toBeUndefined();
  });
});

describe('the addresses that others take first (ADR 0034)', () => {
  it('are gone from the routed network of their server alone', () => {
    const routed = { kind: 'routed', block: '10.216.8.0/21', freeAddresses: 2 } as const;
    const networks = new Map<string, ServerNetwork>([
      ['a', routed],
      ['b', routed],
      ['c', { kind: 'plain' }],
    ]);
    expect(withAddressesTaken(networks, new Map())).toBe(networks);
    expect([
      ...withAddressesTaken(
        networks,
        new Map([
          ['a', 1],
          ['c', 4],
        ]),
      ),
    ]).toEqual([
      ['a', { ...routed, freeAddresses: 1 }],
      ['b', routed],
      ['c', { kind: 'plain' }],
    ]);
    expect(withAddressesTaken(networks, new Map([['b', 3]])).get('b')).toEqual({
      ...routed,
      freeAddresses: 0,
    });
  });
});

describe('serverNetwork (ADR 0034)', () => {
  const block = '10.216.8.0/21';
  const alone = { plainNeighbour: false, subnetLeft: true };

  it('takes the routed network where the server serves it and nothing of the environment runs there', () => {
    expect(serverNetwork(block, undefined)).toEqual({ kind: 'routed', block, freeAddresses: 29 });
    expect(serverNetwork(block, alone)).toEqual({ kind: 'routed', block, freeAddresses: 29 });
  });

  it('keeps the plain network while another application of the environment runs there on it', () => {
    expect(serverNetwork(block, { ...alone, plainNeighbour: true })).toEqual({ kind: 'plain' });
  });

  it('keeps the routed network once the environment holds a /27 there, counting every address held', () => {
    const subnet = { index: 3, usedHosts: 27 };
    expect(serverNetwork(block, { ...alone, subnet })).toEqual({
      kind: 'routed',
      block,
      freeAddresses: 2,
    });
    // A neighbour left on the plain network by an earlier split moves at its next deployment.
    expect(serverNetwork(block, { plainNeighbour: true, subnetLeft: false, subnet })).toEqual({
      kind: 'routed',
      block,
      freeAddresses: 2,
    });
    expect(serverNetwork(block, { ...alone, subnet: { index: 3, usedHosts: 29 } })).toEqual({
      kind: 'routed',
      block,
      freeAddresses: 0,
    });
  });

  it('has no address to give on a server whose /27s are all taken', () => {
    expect(serverNetwork(block, { ...alone, subnetLeft: false })).toEqual({
      kind: 'routed',
      block,
      freeAddresses: 0,
    });
  });

  it('refuses a server that cannot serve the routed network the environment runs on there', () => {
    const subnet = { index: 0, usedHosts: 1 };
    expect(serverNetwork(undefined, { ...alone, subnet })).toEqual({ kind: 'unready' });
  });

  it('keeps the plain network on a server that cannot serve routed networks otherwise', () => {
    expect(serverNetwork(undefined, undefined)).toEqual({ kind: 'plain' });
    expect(serverNetwork(undefined, { ...alone, plainNeighbour: true })).toEqual({ kind: 'plain' });
  });
});
