import { parseConfig } from './config.schema';

const minimal = {
  DATABASE_URL: 'postgresql://shipkeep:shipkeep@localhost:5432/shipkeep',
  SHIPKEEP_KEK_FILE: './deploy/dev/secrets/kek',
};

describe('parseConfig', () => {
  it('applies defaults', () => {
    const cfg = parseConfig(minimal);
    expect(cfg.NODE_ENV).toBe('development');
    expect(cfg.API_PORT).toBe(3000);
    expect(cfg.LOG_LEVEL).toBe('info');
    expect(cfg.AGENT_GATEWAY_ADDR).toBe('0.0.0.0:7443');
    expect(cfg.AGENT_ENROLLMENTS_PER_MINUTE).toBe(20);
    expect(cfg.WEB_DIST_DIR).toBeUndefined();
  });

  it('trusts nobody, loopback, or exactly one address for forwarding headers (ADR 0021)', () => {
    expect(parseConfig(minimal).TRUST_PROXY).toBe('none');
    for (const value of ['none', 'loopback', '172.31.250.1', 'fd00:5b::1'])
      expect(parseConfig({ ...minimal, TRUST_PROXY: value }).TRUST_PROXY).toBe(value);
    for (const value of [
      '',
      'all',
      'true',
      '172.31.250.0/24',
      '172.31.250.1,127.0.0.1',
      '172.31.250.1 ',
      '172.31.250.256',
      'uniquelocal',
    ])
      expect(() => parseConfig({ ...minimal, TRUST_PROXY: value }), value).toThrow(/TRUST_PROXY/);
  });

  // ADR 0037: ranges unique in the installation unless a shared control plane says otherwise.
  it('takes unique or per-organization WireGuard ranges, unique when unset or empty', () => {
    expect(parseConfig(minimal).SHIPKEEP_WIREGUARD_RANGES).toBe('unique');
    expect(
      parseConfig({ ...minimal, SHIPKEEP_WIREGUARD_RANGES: '' }).SHIPKEEP_WIREGUARD_RANGES,
    ).toBe('unique');
    for (const value of ['unique', 'per-organization'])
      expect(
        parseConfig({ ...minimal, SHIPKEEP_WIREGUARD_RANGES: value }).SHIPKEEP_WIREGUARD_RANGES,
      ).toBe(value);
    for (const value of [
      'shared',
      'Per-Organization',
      'per-organization ',
      'per_organization',
      'true',
    ])
      expect(() => parseConfig({ ...minimal, SHIPKEEP_WIREGUARD_RANGES: value }), value).toThrow(
        /SHIPKEEP_WIREGUARD_RANGES/,
      );
  });

  it('wraps the database URL in a Secret', () => {
    const cfg = parseConfig(minimal);
    expect(String(cfg.DATABASE_URL)).not.toContain('shipkeep:shipkeep');
    expect(JSON.stringify(cfg)).not.toContain('shipkeep:shipkeep');
    expect(cfg.DATABASE_URL.expose()).toBe(minimal.DATABASE_URL);
  });

  it('treats empty SMTP settings as unset, and nothing else', () => {
    // A compose file cannot omit a variable: an installation without email leaves them empty
    // (ADR 0020).
    const cfg = parseConfig({
      ...minimal,
      SMTP_HOST: '',
      SMTP_FROM: '',
      SMTP_FROM_NAME: '',
      SMTP_USER: '',
      SMTP_PASSWORD: '',
    });
    expect(cfg.SMTP_HOST).toBeUndefined();
    expect(cfg.SMTP_FROM).toBeUndefined();
    expect(cfg.SMTP_FROM_NAME).toBe('Shipkeep');
    expect(cfg.SMTP_USER).toBeUndefined();
    expect(cfg.SMTP_PASSWORD).toBeUndefined();
    // Other values left empty are still refused.
    expect(() => parseConfig({ ...minimal, DATABASE_URL: '' })).toThrow(/DATABASE_URL/);
    // A host that is set must still be one, and still needs its sender address.
    expect(() => parseConfig({ ...minimal, SMTP_HOST: 'smtp example' })).toThrow(/SMTP_HOST/);
    expect(() => parseConfig({ ...minimal, SMTP_HOST: 'smtp.example.com', SMTP_FROM: '' })).toThrow(
      /SMTP_FROM/,
    );
    // One half of the SMTP credentials is still refused.
    expect(() =>
      parseConfig({
        ...minimal,
        SMTP_HOST: 'smtp.example.com',
        SMTP_FROM: 'a@example.com',
        SMTP_USER: 'u',
        SMTP_PASSWORD: '',
      }),
    ).toThrow(/SMTP_PASSWORD/);
  });

  it('leaves every quota and abuse limit unlimited when unset or empty (ADR 0037)', () => {
    const names = [
      'SHIPKEEP_QUOTA_SERVERS',
      'SHIPKEEP_QUOTA_REGISTRY',
      'SHIPKEEP_QUOTA_LOGS_PER_DAY',
      'SHIPKEEP_QUOTA_DEPLOYMENTS_PER_HOUR',
      'SHIPKEEP_QUOTA_API_REQUESTS_PER_MINUTE',
      'SHIPKEEP_MAX_OWNED_ORGANIZATIONS',
      'SHIPKEEP_ORGANIZATIONS_PER_NETWORK_PER_DAY',
    ] as const;
    const unset = parseConfig(minimal);
    const empty = parseConfig({ ...minimal, ...Object.fromEntries(names.map((n) => [n, ''])) });
    for (const name of names) {
      expect(unset[name], name).toBeUndefined();
      expect(empty[name], name).toBeUndefined();
    }
  });

  it('reads the cloud quotas, sizes with their binary unit (ADR 0037)', () => {
    const cfg = parseConfig({
      ...minimal,
      SHIPKEEP_QUOTA_SERVERS: '3',
      SHIPKEEP_QUOTA_REGISTRY: '5GiB',
      SHIPKEEP_QUOTA_LOGS_PER_DAY: '512MiB',
      SHIPKEEP_QUOTA_DEPLOYMENTS_PER_HOUR: '30',
      SHIPKEEP_QUOTA_API_REQUESTS_PER_MINUTE: '1200',
      SHIPKEEP_MAX_OWNED_ORGANIZATIONS: '3',
      SHIPKEEP_ORGANIZATIONS_PER_NETWORK_PER_DAY: '10',
    });
    expect(cfg.SHIPKEEP_QUOTA_SERVERS).toBe(3);
    expect(cfg.SHIPKEEP_QUOTA_REGISTRY).toBe(5 * 1024 ** 3);
    expect(cfg.SHIPKEEP_QUOTA_LOGS_PER_DAY).toBe(512 * 1024 ** 2);
    expect(cfg.SHIPKEEP_QUOTA_DEPLOYMENTS_PER_HOUR).toBe(30);
    expect(cfg.SHIPKEEP_QUOTA_API_REQUESTS_PER_MINUTE).toBe(1200);
    expect(cfg.SHIPKEEP_MAX_OWNED_ORGANIZATIONS).toBe(3);
    expect(cfg.SHIPKEEP_ORGANIZATIONS_PER_NETWORK_PER_DAY).toBe(10);
    // A size in bytes, or in KiB, MiB, GiB or TiB; zero is a limit too.
    expect(
      parseConfig({ ...minimal, SHIPKEEP_QUOTA_REGISTRY: '1000' }).SHIPKEEP_QUOTA_REGISTRY,
    ).toBe(1000);
    expect(
      parseConfig({ ...minimal, SHIPKEEP_QUOTA_LOGS_PER_DAY: '1TiB' }).SHIPKEEP_QUOTA_LOGS_PER_DAY,
    ).toBe(1024 ** 4);
    expect(parseConfig({ ...minimal, SHIPKEEP_QUOTA_SERVERS: '0' }).SHIPKEEP_QUOTA_SERVERS).toBe(0);
  });

  it('refuses a malformed, negative, fractional or oversized quota', () => {
    for (const [name, value] of [
      ['SHIPKEEP_QUOTA_SERVERS', '-1'],
      ['SHIPKEEP_QUOTA_SERVERS', '2.5'],
      ['SHIPKEEP_QUOTA_SERVERS', 'three'],
      ['SHIPKEEP_QUOTA_SERVERS', '1000001'],
      ['SHIPKEEP_QUOTA_REGISTRY', '5 GiB'],
      ['SHIPKEEP_QUOTA_REGISTRY', '5GB'],
      ['SHIPKEEP_QUOTA_REGISTRY', '5gib'],
      ['SHIPKEEP_QUOTA_REGISTRY', '-5GiB'],
      ['SHIPKEEP_QUOTA_REGISTRY', '0x10'],
      ['SHIPKEEP_QUOTA_REGISTRY', '99999999TiB'],
      ['SHIPKEEP_QUOTA_LOGS_PER_DAY', '1e9'],
      ['SHIPKEEP_QUOTA_DEPLOYMENTS_PER_HOUR', '-3'],
      // The API of an organization cannot be closed to its own members by a setting.
      ['SHIPKEEP_QUOTA_API_REQUESTS_PER_MINUTE', '0'],
      ['SHIPKEEP_MAX_OWNED_ORGANIZATIONS', '-1'],
      ['SHIPKEEP_ORGANIZATIONS_PER_NETWORK_PER_DAY', '0'],
    ] as const)
      expect(() => parseConfig({ ...minimal, [name]: value }), `${name}=${value}`).toThrow(name);
  });

  it('opens to backup storages only the private networks the operator lists (ADR 0038)', () => {
    const read = (value: string) =>
      parseConfig({ ...minimal, SHIPKEEP_BACKUP_PRIVATE_NETWORKS: value })
        .SHIPKEEP_BACKUP_PRIVATE_NETWORKS;
    expect(parseConfig(minimal).SHIPKEEP_BACKUP_PRIVATE_NETWORKS).toBeUndefined();
    expect(read('')).toBeUndefined();
    expect(read('192.168.10.0/24, 10.0.0.5/32')).toEqual(['192.168.10.0/24', '10.0.0.5/32']);
    for (const value of ['true', '0.0.0.0/0', '127.0.0.1/32', '169.254.169.254/32', '10.0.0.5'])
      expect(() => read(value), value).toThrow(/SHIPKEEP_BACKUP_PRIVATE_NETWORKS/);
  });

  it('coerces and bounds numbers', () => {
    expect(parseConfig({ ...minimal, API_PORT: '8080' }).API_PORT).toBe(8080);
    expect(() => parseConfig({ ...minimal, API_PORT: '70000' })).toThrow(/API_PORT/);
    expect(() => parseConfig({ ...minimal, API_PORT: 'abc' })).toThrow(/API_PORT/);
  });

  it('parses booleans from strings', () => {
    expect(parseConfig({ ...minimal, OPENAPI_UI: 'true' }).OPENAPI_UI).toBe(true);
    expect(parseConfig({ ...minimal, OPENAPI_UI: '0' }).OPENAPI_UI).toBe(false);
    expect(parseConfig(minimal).OPENAPI_UI).toBeUndefined();
  });

  it('lists every problem at once without echoing secrets', () => {
    let message = '';
    try {
      parseConfig({ DATABASE_URL: 'mysql://u:hunter2@db/x', LOG_LEVEL: 'loud' });
    } catch (error: unknown) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('DATABASE_URL');
    expect(message).toContain('LOG_LEVEL');
    expect(message).toContain('SHIPKEEP_KEK_FILE');
    expect(message).not.toContain('hunter2');
  });

  it('rejects non-http public URLs and malformed gateway addresses', () => {
    expect(() => parseConfig({ ...minimal, API_PUBLIC_URL: 'ftp://x' })).toThrow(/API_PUBLIC_URL/);
    expect(() => parseConfig({ ...minimal, AGENT_GATEWAY_ADDR: 'nope' })).toThrow(
      /AGENT_GATEWAY_ADDR/,
    );
    expect(() => parseConfig({ ...minimal, AGENT_GATEWAY_ADDR: 'localhost:99999' })).toThrow(
      /AGENT_GATEWAY_ADDR/,
    );
    expect(() =>
      parseConfig({ ...minimal, AGENT_GATEWAY_SERVER_NAME: 'https://example.com/path' }),
    ).toThrow(/AGENT_GATEWAY_SERVER_NAME/);
  });
  it('bounds the enrollment quota', () => {
    expect(
      parseConfig({ ...minimal, AGENT_ENROLLMENTS_PER_MINUTE: '60' }).AGENT_ENROLLMENTS_PER_MINUTE,
    ).toBe(60);
    for (const value of ['0', '-1', '1.5', '10001', 'many'])
      expect(() => parseConfig({ ...minimal, AGENT_ENROLLMENTS_PER_MINUTE: value })).toThrow(
        /AGENT_ENROLLMENTS_PER_MINUTE/,
      );
  });
  it('accepts an explicit built web directory and rejects invalid paths without echoing them', () => {
    expect(
      parseConfig({ ...minimal, WEB_DIST_DIR: '/opt/shipkeep/web/browser' }).WEB_DIST_DIR,
    ).toBe('/opt/shipkeep/web/browser');
    expect(() => parseConfig({ ...minimal, WEB_DIST_DIR: '' })).toThrow('WEB_DIST_DIR');
    expect(() =>
      parseConfig({ ...minimal, WEB_DIST_DIR: `private-fixture${String.fromCharCode(0)}` }),
    ).toThrow('WEB_DIST_DIR');
  });

  it('requires a safe public origin and HTTPS in production', () => {
    for (const API_PUBLIC_URL of [
      'http://user:password@example.com',
      'https://example.com/path',
      'https://example.com/?token=value',
      'https://example.com/#token',
    ]) {
      expect(() => parseConfig({ ...minimal, API_PUBLIC_URL })).toThrow(/API_PUBLIC_URL/);
    }
    expect(() => parseConfig({ ...minimal, NODE_ENV: 'production' })).toThrow(/HTTPS/);
    expect(() =>
      parseConfig({ ...minimal, NODE_ENV: 'production', API_PUBLIC_URL: 'https://example.com' }),
    ).not.toThrow();
  });

  it('validates SMTP configuration and redacts its password', () => {
    expect(() => parseConfig({ ...minimal, SMTP_HOST: 'smtp.example.com' })).toThrow(/SMTP_FROM/);
    expect(() => parseConfig({ ...minimal, SMTP_USER: 'test-user' })).toThrow(/SMTP_PASSWORD/);
    const smtp = {
      SMTP_HOST: 'smtp.example.com',
      SMTP_FROM: 'mail@example.com',
      SMTP_USER: 'test-user',
      SMTP_PASSWORD: 'smtp-test-password',
    };
    const parsed = parseConfig({ ...minimal, ...smtp });
    expect(parsed.SMTP_PORT).toBe(465);
    expect(parsed.SMTP_PASSWORD?.expose()).toBe(smtp.SMTP_PASSWORD);
    expect(JSON.stringify(parsed)).not.toContain(smtp.SMTP_PASSWORD);
    expect(() =>
      parseConfig({ ...minimal, ...smtp, SMTP_FROM: 'mail@example.com\r\nBcc: other@example.com' }),
    ).toThrow();
    // The name shown next to the address: words only, since it goes in a mail header.
    for (const name of ['Shipkeep Cloud', 'Atelier Éclair', "L'Atelier & Co. 2-B"])
      expect(parseConfig({ ...minimal, SMTP_FROM_NAME: name }).SMTP_FROM_NAME).toBe(name);
    for (const name of [
      'Shipkeep\r\nBcc: other@example.com',
      'Shipkeep\nX: y',
      'Bank <security@example.com>',
      'a, b',
      '"quoted"',
      'someone@example.com',
      '=?UTF-8?Q?x?=',
      ' Shipkeep',
      'x'.repeat(65),
    ])
      expect(() => parseConfig({ ...minimal, SMTP_FROM_NAME: name }), name).toThrow(
        /SMTP_FROM_NAME/,
      );
  });
  it('asks for no legal document unless both its address and its version are set (#711)', () => {
    const parsed = parseConfig(minimal);
    expect(parsed.SHIPKEEP_TERMS_URL).toBeUndefined();
    expect(parsed.SHIPKEEP_DPA_VERSION).toBeUndefined();
    // A compose file leaves them empty: that is unset.
    const empty = parseConfig({
      ...minimal,
      SHIPKEEP_TERMS_URL: '',
      SHIPKEEP_TERMS_VERSION: '',
      SHIPKEEP_PRIVACY_URL: '',
      SHIPKEEP_PRIVACY_VERSION: '',
      SHIPKEEP_DPA_URL: '',
      SHIPKEEP_DPA_VERSION: '',
    });
    expect(empty.SHIPKEEP_PRIVACY_URL).toBeUndefined();
    const legal = {
      SHIPKEEP_TERMS_URL: 'https://shipkeep.dev/legal/terms/2026-12-18',
      SHIPKEEP_TERMS_VERSION: '2026-12-18',
      SHIPKEEP_PRIVACY_URL: 'https://shipkeep.dev/legal/privacy/2026-12-18',
      SHIPKEEP_PRIVACY_VERSION: '2026-12-18',
      SHIPKEEP_DPA_URL: 'https://shipkeep.dev/legal/dpa/1.0',
      SHIPKEEP_DPA_VERSION: '1.0',
    };
    expect(parseConfig({ ...minimal, ...legal })).toMatchObject(legal);
    expect(
      parseConfig({ ...minimal, ...legal, NODE_ENV: 'production', API_PUBLIC_URL: 'https://x.io' }),
    ).toMatchObject(legal);
    // One half of a pair is refused, naming the missing half.
    expect(() => parseConfig({ ...minimal, SHIPKEEP_TERMS_URL: legal.SHIPKEEP_TERMS_URL })).toThrow(
      /SHIPKEEP_TERMS_VERSION/,
    );
    expect(() => parseConfig({ ...minimal, SHIPKEEP_DPA_VERSION: '1.0' })).toThrow(
      /SHIPKEEP_DPA_URL/,
    );
    for (const SHIPKEEP_PRIVACY_VERSION of ['../2', '1 2', 'v1;', '-1', 'x'.repeat(65), 'é'])
      expect(() => parseConfig({ ...minimal, ...legal, SHIPKEEP_PRIVACY_VERSION })).toThrow(
        /SHIPKEEP_PRIVACY_VERSION/,
      );
    for (const SHIPKEEP_TERMS_URL of [
      'javascript:alert(1)',
      'ftp://shipkeep.dev/terms',
      'https://user:secret@shipkeep.dev/terms',
      'shipkeep.dev/terms',
      `https://shipkeep.dev/${'x'.repeat(2048)}`,
    ])
      expect(
        () => parseConfig({ ...minimal, ...legal, SHIPKEEP_TERMS_URL }),
        SHIPKEEP_TERMS_URL,
      ).toThrow(/SHIPKEEP_TERMS_URL/);
    // The texts are public pages: HTTPS in production.
    expect(() =>
      parseConfig({
        ...minimal,
        ...legal,
        SHIPKEEP_DPA_URL: 'http://shipkeep.dev/legal/dpa/1.0',
        NODE_ENV: 'production',
        API_PUBLIC_URL: 'https://x.io',
      }),
    ).toThrow(/SHIPKEEP_DPA_URL: must use HTTPS/);
  });

  it('is put on hold by one exact word, and by nothing else (ADR 0028)', () => {
    expect(parseConfig(minimal).SHIPKEEP_HOLD).toBe(false);
    // Compose passes it empty whenever no upgrade runs.
    expect(parseConfig({ ...minimal, SHIPKEEP_HOLD: '' }).SHIPKEEP_HOLD).toBe(false);
    expect(parseConfig({ ...minimal, SHIPKEEP_HOLD: 'upgrade' }).SHIPKEEP_HOLD).toBe(true);
    for (const value of ['1', 'true', 'false', 'Upgrade', 'upgrade '])
      expect(() => parseConfig({ ...minimal, SHIPKEEP_HOLD: value }), value).toThrow(
        /SHIPKEEP_HOLD/,
      );
  });

  it('keeps the monitoring token secret, off when empty, and long enough (ADR 0037)', () => {
    expect(parseConfig(minimal).SHIPKEEP_MONITOR_TOKEN).toBeUndefined();
    // Compose passes it empty when .env does not set it.
    expect(parseConfig({ ...minimal, SHIPKEEP_MONITOR_TOKEN: '' }).SHIPKEEP_MONITOR_TOKEN).toBe(
      undefined,
    );
    const token = 'f3a9c2e1'.repeat(8);
    const parsed = parseConfig({ ...minimal, SHIPKEEP_MONITOR_TOKEN: token });
    expect(parsed.SHIPKEEP_MONITOR_TOKEN?.expose()).toBe(token);
    expect(JSON.stringify(parsed)).not.toContain(token);
    for (const value of [
      'short-token',
      'a'.repeat(31),
      'a'.repeat(257),
      `${'a'.repeat(40)} b`,
      `${'a'.repeat(40)}\n`,
      `${'a'.repeat(40)}"`,
      'é'.repeat(40),
    ]) {
      let message = '';
      try {
        parseConfig({ ...minimal, SHIPKEEP_MONITOR_TOKEN: value });
      } catch (error: unknown) {
        message = error instanceof Error ? error.message : '';
      }
      expect(message, value).toContain('SHIPKEEP_MONITOR_TOKEN');
      expect(message).not.toContain(value.trim());
    }
  });
});
