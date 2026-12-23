import { type FleetNode } from '../fleet/fleet-api';

import { addressOutlook } from './launch-address';

const node = (change: Partial<FleetNode> = {}): FleetNode =>
  ({
    id: 'n1',
    name: 'edge-1',
    status: 'ready',
    facts: { role: 'worker' },
    publicAddresses: ['8.8.8.8'],
    applicationDomain: null,
    ...change,
  }) as FleetNode;

describe('where an application will answer', () => {
  it('is under the domain of its server, in HTTPS', () => {
    expect(addressOutlook([node({ applicationDomain: 'apps.example.com' })])).toEqual({
      kind: 'https',
      text: { t: 'It answers in HTTPS, under {domain}.', values: { domain: 'apps.example.com' } },
    });
    const two = [
      node({ applicationDomain: 'a.example.com' }),
      node({ id: 'n2', applicationDomain: 'b.example.com' }),
    ];
    expect(addressOutlook(two)).toMatchObject({ kind: 'https' });
    expect(addressOutlook(two).text.values).toBeUndefined();
  });

  it('is a test address without one, and says which server to set up', () => {
    expect(addressOutlook([node()])).toMatchObject({
      kind: 'test',
      server: { id: 'n1', name: 'edge-1' },
    });
    expect(addressOutlook([node(), node({ id: 'n2' })]).server).toBeUndefined();
    expect(addressOutlook([node({ publicAddresses: [] })]).kind).toBe('none');
  });

  it('depends on the server when they differ', () => {
    expect(
      addressOutlook([node(), node({ id: 'n2', applicationDomain: 'apps.example.com' })]).kind,
    ).toBe('depends');
  });

  it('counts only the servers that can run it', () => {
    expect(addressOutlook([]).kind).toBe('no-server');
    expect(addressOutlook([node({ status: 'down' })]).kind).toBe('no-server');
    expect(addressOutlook([node({ facts: { role: 'control-plane-only' } })]).kind).toBe(
      'no-server',
    );
    expect(addressOutlook(null).kind).toBe('unknown');
  });
});
