import { describe, expect, it } from 'vitest';

import {
  catalogueOf,
  errorCodeOf,
  listPageOf,
  orderedServerOf,
  publicKeyOf,
  serverOf,
} from './hetzner-api';

const price = (location: string, net: string, gross: string) => ({
  location,
  price_hourly: { net: '0.0100', gross: '0.0119' },
  price_monthly: { net, gross },
});
const at = (name: string, overrides: object = {}) => ({
  id: 1,
  name,
  deprecation: null,
  recommended: true,
  available: true,
  ...overrides,
});
const type = (overrides: object = {}) => ({
  id: 114,
  name: 'cx33',
  cores: 4,
  memory: 8,
  disk: 80,
  cpu_type: 'shared',
  architecture: 'x86',
  prices: [price('nbg1', '8.4900', '10.1031'), price('hel1', '8.4900', '10.1031')],
  locations: [at('nbg1'), at('hel1', { available: false })],
  ...overrides,
});
const locations = [
  { id: 2, name: 'nbg1', city: 'Nuremberg', country: 'DE' },
  { id: 3, name: 'hel1', city: 'Helsinki', country: 'FI' },
  { id: 4, name: 'ash', city: 'Ashburn, VA', country: 'US' },
];
const pricing = (overrides: object = {}) => ({
  pricing: {
    currency: 'EUR',
    vat_rate: '19.00',
    primary_ips: [
      { type: 'ipv6', prices: [price('nbg1', '9.0000', '9.0000')] },
      {
        type: 'ipv4',
        prices: [price('nbg1', '0.5000', '0.5950'), price('hel1', '0.5000', '0.5950')],
      },
    ],
    ...overrides,
  },
});

describe('what Hetzner sells', () => {
  it('gives each type once by place, with the price of its IPv4 address', () => {
    expect(catalogueOf(locations, [type()], pricing())).toEqual({
      currency: 'EUR',
      // Nothing is sold in Ashburn: the place is not offered.
      places: [
        { id: 'nbg1', city: 'Nuremberg', country: 'DE' },
        { id: 'hel1', city: 'Helsinki', country: 'FI' },
      ],
      offers: [
        {
          type: 'cx33',
          place: 'nbg1',
          processors: 4,
          dedicated: false,
          architecture: 'x86',
          memoryGb: 8,
          diskGb: 80,
          monthly: { net: 899, gross: 1070 },
          available: true,
        },
        expect.objectContaining({ place: 'hel1', available: false }),
      ],
    });
  });

  it('puts the cheapest first', () => {
    const cheap = type({ name: 'cx23', memory: 4, prices: [price('nbg1', '5.4900', '6.5331')] });
    const read = catalogueOf(locations, [type(), cheap], pricing());
    expect(read?.offers.map((offer) => offer.type)).toEqual(['cx23', 'cx33', 'cx33']);
  });

  it.each([
    ['is on its way out', { locations: [at('nbg1', { deprecation: { announced: 'x' } })] }],
    ['has no word on its end', { locations: [{ ...at('nbg1'), deprecation: undefined }] }],
    ['has no price there', { prices: [price('ash', '8.4900', '10.1031')] }],
    ['has a price that is not one', { prices: [price('nbg1', 'free', '0')] }],
    ['is too small', { memory: 1 }],
    ['has no known processor', { architecture: 'mips' }],
    ['has a name that is not one', { name: '../servers' }],
    ['has a size that is not one', { cores: '4' }],
    ['is not an object', undefined],
  ])('leaves out a type that %s', (_, overrides) => {
    const types = [overrides ? type(overrides) : 'cx33', type({ name: 'cx43' })];
    const read = catalogueOf(locations, types, pricing());
    expect(new Set(read?.offers.map((offer) => offer.type))).toEqual(new Set(['cx43']));
  });

  it('sells nothing in a place where the address has no price', () => {
    const read = catalogueOf(locations, [type()], pricing({ primary_ips: [] }));
    expect(read).toEqual({ currency: 'EUR', places: [], offers: [] });
  });

  it('is nothing without a currency', () => {
    expect(catalogueOf(locations, [type()], pricing({ currency: '€' }))).toBeUndefined();
    expect(catalogueOf(locations, [type()], {})).toBeUndefined();
    expect(catalogueOf(locations, [type()], null)).toBeUndefined();
  });

  it('leaves out a place that is not one', () => {
    const odd = [
      ...locations,
      null,
      { name: 'x', city: 'X' },
      { name: 'a/b', city: 'X', country: 'DE' },
    ];
    expect(catalogueOf(odd, [type()], pricing())?.places).toHaveLength(2);
  });
});

describe('a server of Hetzner', () => {
  const server = {
    id: 42,
    name: 'web-1',
    labels: { 'shipkeep-order': '0193f0a0-0000-7000-8000-000000000001' },
    public_net: {
      ipv4: { ip: '203.0.113.24', blocked: false },
      ipv6: { ip: '2001:db8:c17::/64', blocked: false },
    },
  };

  it('is read without the root password beside it', () => {
    const read = serverOf({ server, root_password: 'fake-root-password' });
    expect(read).toEqual({
      id: 42,
      orderId: '0193f0a0-0000-7000-8000-000000000001',
      address: '203.0.113.24',
      network: '2001:db8:c17::/64',
    });
    expect(JSON.stringify(read)).not.toContain('fake-root-password');
  });

  it('may have no label and no address', () => {
    expect(orderedServerOf({ id: 42, labels: {}, public_net: { ipv4: null } })).toEqual({
      id: 42,
      orderId: null,
      address: null,
      network: null,
    });
    for (const ip of ['2001:db8::1', '2001:db8::/32', '203.0.113.0/64', '::/64; reboot', 7])
      expect(orderedServerOf({ ...server, public_net: { ipv6: { ip } } })?.network).toBeNull();
    expect(
      orderedServerOf({ ...server, public_net: { ipv4: { ip: '203.0.113.24; reboot' } } })?.address,
    ).toBeNull();
  });

  it.each([[null], [[]], ['x'], [{}], [{ server: { id: '42' } }], [{ server: { id: -1 } }]])(
    'is not %j',
    (raw) => {
      expect(serverOf(raw)).toBeUndefined();
    },
  );
});

describe('the other answers of Hetzner', () => {
  it('gives a page and the number of the next one', () => {
    expect(listPageOf({ servers: [1], meta: { pagination: { next_page: 2 } } }, 'servers')).toEqual(
      { items: [1], next: 2 },
    );
    expect(
      listPageOf({ servers: [], meta: { pagination: { next_page: null } } }, 'servers'),
    ).toEqual({ items: [], next: null });
    expect(listPageOf({ servers: [] }, 'servers')).toEqual({ items: [], next: null });
    expect(listPageOf({ servers: {} }, 'servers')).toBeUndefined();
    expect(listPageOf([], 'servers')).toBeUndefined();
  });

  it('gives a public key by its name, never by its content', () => {
    expect(publicKeyOf({ id: 7, name: 'laptop', public_key: 'ssh-ed25519 AAAA' })).toEqual({
      id: 7,
      name: 'laptop',
    });
    expect(publicKeyOf({ id: 7, name: '' })).toBeUndefined();
    expect(publicKeyOf({ name: 'laptop' })).toBeUndefined();
  });

  it('gives the code of an error, never its text', () => {
    expect(errorCodeOf({ error: { code: 'forbidden', message: 'x' } })).toBe('forbidden');
    expect(errorCodeOf({ error: { code: 403 } })).toBeUndefined();
    expect(errorCodeOf('<html>')).toBeUndefined();
  });
});
