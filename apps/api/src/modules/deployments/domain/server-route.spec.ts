import { addressLabel, automaticAddress, serverRoute } from './server-route';

const PANEL = 'panel.example.com';
const NONE = { applicationDomain: null, publicAddresses: [] };
const V4 = { applicationDomain: null, publicAddresses: ['203.0.113.7'] };
const V6 = { applicationDomain: null, publicAddresses: ['2001:db8:1:2:3:4:5:6'] };
const APPS = { applicationDomain: 'apps.example.com', publicAddresses: ['203.0.113.7'] };

describe('automaticAddress', () => {
  const name = (label: string, server = V4) =>
    automaticAddress(label, [], server, PANEL)?.hostname.replace(/\.sslip\.io$/, '');

  it("is under the server's domain, in HTTPS, whatever else the application has", () => {
    const expected = { hostname: 'web.apps.example.com', tls: 'auto' };
    expect(automaticAddress('web', [], APPS, PANEL)).toEqual(expected);
    expect(automaticAddress('web', ['www.example.com'], APPS, PANEL)).toEqual(expected);
    // No public address is needed: a proxy can stand in front of the server.
    expect(automaticAddress('web', [], { ...APPS, publicAddresses: [] }, PANEL)).toEqual(expected);
  });

  it('is a test address in plain HTTP on a server without one', () => {
    expect(automaticAddress('web', [], V4, PANEL)).toEqual({
      hostname: 'web.203-0-113-7.sslip.io',
      tls: 'off',
    });
  });

  it('is nothing on such a server once the application has a domain, or without an address', () => {
    expect(automaticAddress('web', ['www.example.com'], V4, PANEL)).toBeNull();
    expect(automaticAddress('web', [], NONE, PANEL)).toBeNull();
    expect(automaticAddress('web', [], {}, PANEL)).toBeNull();
  });

  it('prefers IPv4, which every visitor has', () => {
    const both = { ...V6, publicAddresses: [...V6.publicAddresses, '203.0.113.7'] };
    expect(name('web', both)).toBe('web.203-0-113-7');
  });

  // sslip.io answers 2001-db8-1-2-3-4-5-6 with 1.2.3.4 to who asks for IPv4: another machine.
  it('writes every digit of an IPv6 address, which can then be read one way only', () => {
    expect(name('web', V6)).toBe('web.2001-0db8-0001-0002-0003-0004-0005-0006');
    for (const [address, written] of [
      ['2a01:4f8:c17:1234::', '2a01-04f8-0c17-1234-0000-0000-0000-0000'],
      ['2001:db8::1', '2001-0db8-0000-0000-0000-0000-0000-0001'],
      ['2001:db8:0:1::2:3', '2001-0db8-0000-0001-0000-0000-0002-0003'],
    ] as const)
      expect(name('web', { ...V6, publicAddresses: [address] })).toBe(`web.${written}`);
  });

  // Asked on 2026-12-23: sslip.io reads the first address it finds in a name, the label included.
  it.each([
    ['web-10-0-0-1', 'web10001app'],
    ['10-0-0-1', '10001app'],
    ['web-7f000001', 'web7f000001app'],
    ['cafebabe', 'cafebabeapp'],
    ['a--b', 'abapp'],
    ['a-b-c-d-e-f-1-2', 'abcdef12app'],
  ])('never lets a label be read as an address: %s', (label, written) => {
    expect(name(label)).toBe(`${written}.203-0-113-7`);
    // Under a domain, it is only a name.
    expect(automaticAddress(label, [], APPS, PANEL)?.hostname).toBe(`${label}.apps.example.com`);
  });

  it.each(['web', 'web-1-2-3', 'web-ab12cd', 'a-b-c-d-e-f-1', 'cafeba-be', 'v2-2026-12-23'])(
    'keeps a label that cannot be: %s',
    (label) => {
      expect(name(label)).toBe(`${label}.203-0-113-7`);
    },
  );

  it("is never the control plane's own name", () => {
    expect(
      automaticAddress('panel', [], V4, 'PANEL.203-0-113-7.sslip.io.'),
      'the control plane is at a test address too',
    ).toBeNull();
    expect(
      automaticAddress('panel', [], { ...APPS, applicationDomain: 'example.com' }, PANEL),
    ).toBeNull();
  });
});

describe('serverRoute', () => {
  const plain = { hostname: 'web.203-0-113-7.sslip.io', tls: 'off' } as const;
  const own = { hostname: 'web.apps.example.com', tls: 'auto' } as const;

  it('has the domains, then the automatic address', () => {
    expect(serverRoute(['www.example.com'], own)).toEqual({
      hosts: ['www.example.com', 'web.apps.example.com'],
      tls: 'auto',
    });
    expect(serverRoute([], own)).toEqual({ hosts: ['web.apps.example.com'], tls: 'auto' });
    expect(serverRoute(['www.example.com'], null)).toEqual({
      hosts: ['www.example.com'],
      tls: 'auto',
    });
    expect(serverRoute([], null)).toEqual({ hosts: [], tls: 'auto' });
  });

  it('names an address that is also a domain once', () => {
    expect(serverRoute(['web.apps.example.com'], own).hosts).toEqual(['web.apps.example.com']);
  });

  it('serves a test address in plain HTTP, and never a domain with it', () => {
    expect(serverRoute([], plain)).toEqual({ hosts: [plain.hostname], tls: 'off' });
    expect(serverRoute(['www.example.com'], plain)).toEqual({
      hosts: ['www.example.com'],
      tls: 'auto',
    });
  });
});

describe('addressLabel', () => {
  it("is the application's name while nobody else has it", () => {
    expect(addressLabel('web', false, PANEL, () => 'x')).toBe('web');
  });

  it('gets 6 characters more otherwise', () => {
    const label = addressLabel('web', true, PANEL);
    expect(label).toMatch(/^web-[a-z0-9]{6}$/);
    expect(addressLabel('web', true, PANEL)).not.toBe(label);
  });

  it("does so too when the name is the control plane's first label", () => {
    expect(addressLabel('panel', false, 'Panel.example.com')).toMatch(/^panel-[a-z0-9]{6}$/);
  });

  it('always fits one label of a name', () => {
    expect(addressLabel('a'.repeat(40), true, PANEL).length).toBeLessThanOrEqual(63);
  });
});
