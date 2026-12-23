import { MAX_APPLICATION_DOMAIN_LENGTH, nodeApplicationDomain } from './application-domain';

describe('nodeApplicationDomain', () => {
  const PANEL = 'panel.shipkeep.example';

  it('keeps a full name, in lower case', () => {
    expect(nodeApplicationDomain('Apps.Example.com', PANEL)).toBe('apps.example.com');
    expect(nodeApplicationDomain('example.com', PANEL)).toBe('example.com');
    expect(nodeApplicationDomain('xn--caf-dma.example', PANEL)).toBe('xn--caf-dma.example');
  });

  it.each([
    '',
    'localhost',
    '*.apps.example.com',
    'apps.example.com.',
    ' apps.example.com',
    'apps..example.com',
    '-apps.example.com',
    'apps_1.example.com',
    'https://apps.example.com',
    'apps.example.com:443',
    'apps.example.com/x',
    '203.0.113.7',
    'apps.example.com\nevil.example.com',
    'café.example.com',
    // An agent would refuse every route of its applications.
    'apps.example.xn--p1ai',
    'apps.example.c0m',
    `${'a'.repeat(64)}.example.com`,
  ])('refuses %j without repeating it', (value) => {
    expect(() => nodeApplicationDomain(value, PANEL)).toThrow(
      expect.objectContaining({ code: 'node_application_domain_invalid', details: undefined }),
    );
  });

  it('leaves room for the label of an application', () => {
    const longest = `${'a.'.repeat(93)}bbb`;
    expect(longest).toHaveLength(MAX_APPLICATION_DOMAIN_LENGTH);
    expect(nodeApplicationDomain(longest, PANEL)).toBe(longest);
    expect(() => nodeApplicationDomain(`${longest}b`, PANEL)).toThrow(
      expect.objectContaining({ code: 'node_application_domain_invalid' }),
    );
  });

  it("refuses the control plane's name and its parents, whose labels could be that name", () => {
    for (const value of [PANEL, 'Shipkeep.Example'])
      expect(() => nodeApplicationDomain(value, PANEL)).toThrow(
        expect.objectContaining({ code: 'node_application_domain_reserved' }),
      );
    expect(() => nodeApplicationDomain('shipkeep.example', 'PANEL.shipkeep.example.')).toThrow(
      expect.objectContaining({ code: 'node_application_domain_reserved' }),
    );
    // Beside it, under it, and a name that only ends the same way.
    for (const value of ['apps.shipkeep.example', `apps.${PANEL}`, 'keep.example'])
      expect(nodeApplicationDomain(value, PANEL)).toBe(value);
  });
});
