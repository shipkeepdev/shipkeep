import { serverDeletionResult, serverOrderIntent, serverOrderResult } from './server-order';

describe('what the operation of an order keeps', () => {
  const orderId = '0193f0a0-0000-7000-8000-000000000001';

  it('is the order, and nothing that was written beside it', () => {
    expect(serverOrderIntent({ orderId, key: 'fake', firstBoot: '#!/bin/bash' })).toEqual({
      orderId,
    });
    for (const other of [null, 'x', {}, { orderId: 7 }, { orderId: `${orderId}, x` }])
      expect(serverOrderIntent(other)).toBeUndefined();
  });

  it('is the server that was created', () => {
    const server = { serverId: 42, address: '203.0.113.24', network: '2001:db8:c17::/64' };
    expect(serverOrderResult({ ...server, password: 'fake' })).toEqual(server);
    expect(serverOrderResult({ serverId: 42, address: null, network: null })).toBeDefined();
    for (const other of [
      null,
      {},
      { ...server, serverId: '42' },
      { ...server, serverId: 0 },
      { ...server, serverId: 4.2 },
      { ...server, address: undefined },
      { ...server, network: 'x'.repeat(50) },
    ])
      expect(serverOrderResult(other)).toBeUndefined();
  });

  it('is whether the server to delete was still there', () => {
    expect(serverDeletionResult({ found: false, serverId: 42 })).toEqual({ found: false });
    for (const other of [null, {}, { found: 'true' }])
      expect(serverDeletionResult(other)).toBeUndefined();
  });
});
