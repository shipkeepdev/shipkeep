import { UNLIMITED } from '../../quotas/domain/quota';

import {
  heaviestFirst,
  logBytesOn,
  quotasText,
  registryBytesOf,
  USAGE_HEADER,
  usageLine,
  type UsageRow,
} from './usage';

const row = (overrides: Partial<UsageRow>): UsageRow => ({
  id: '0190f5a8-7b1c-7e2d-8f3a-000000000001',
  slug: 'atelier',
  suspension: null,
  servers: 1,
  registryBytes: null,
  logBytesToday: null,
  deployments24h: 0,
  quotas: null,
  ...overrides,
});

describe('the usage report (ADR 0037, section 5)', () => {
  it('lists the heaviest organization first, to find an outlier', () => {
    const rows = [
      row({ slug: 'quiet' }),
      row({ slug: 'deploys', deployments24h: 40 }),
      row({ slug: 'images', registryBytes: 6 * 2 ** 30 }),
      row({ slug: 'logs', logBytesToday: 600 * 2 ** 20 }),
      row({ slug: 'servers', servers: 3 }),
      row({ slug: 'also-quiet' }),
    ];
    expect([...rows].sort(heaviestFirst).map((entry) => entry.slug)).toEqual([
      'images',
      'logs',
      'deploys',
      'servers',
      'also-quiet',
      'quiet',
    ]);
  });

  it('prints one line per organization, under a header, with what is not measured as a dash', () => {
    expect(USAGE_HEADER.split('\t')).toEqual([
      'id',
      'slug',
      'suspended',
      'servers',
      'registry_bytes',
      'log_bytes_today',
      'deployments_24h',
      'quotas',
    ]);
    expect(usageLine(row({ servers: 2, deployments24h: 7 }))).toBe(
      '0190f5a8-7b1c-7e2d-8f3a-000000000001\tatelier\t-\t2\t-\t-\t7\t-',
    );
    expect(
      usageLine(
        row({
          suspension: 'abuse',
          registryBytes: 1234,
          logBytesToday: 0,
          quotas: 'servers=3',
        }),
      ),
    ).toBe('0190f5a8-7b1c-7e2d-8f3a-000000000001\tatelier\tabuse\t1\t1234\t0\t0\tservers=3');
  });

  it('takes the images as last measured, and the logs of the UTC day only', () => {
    const stored = {
      registryBytes: 1234,
      registryMeasuredAt: new Date('2026-12-18T03:30:00Z'),
      logDay: '2026-12-18',
      logBytes: 5678,
    };
    expect(registryBytesOf(stored)).toBe(1234);
    // Never measured: no figure, rather than a zero that looks measured.
    expect(registryBytesOf({ ...stored, registryMeasuredAt: null })).toBeNull();
    expect(registryBytesOf(undefined)).toBeNull();
    expect(logBytesOn(stored, new Date('2026-12-18T23:59:59.999Z'))).toBe(5678);
    // The count of another day says nothing of today, which has none yet.
    expect(logBytesOn(stored, new Date('2026-12-19T00:00:00Z'))).toBe(0);
    expect(logBytesOn({ ...stored, logDay: null }, new Date('2026-12-18T12:00:00Z'))).toBe(0);
    expect(logBytesOn(undefined, new Date('2026-12-18T12:00:00Z'))).toBe(0);
  });

  it('lists the limits in force, marking the organization’s own, and none when there are none', () => {
    expect(quotasText(UNLIMITED, {})).toBeNull();
    expect(
      quotasText(
        { servers: 3, registry: 5 * 2 ** 30, logs: null, deployments: 0, api_requests: 1200 },
        { deployments: 0, api_requests: 1200 },
      ),
    ).toBe('servers=3,registry=5368709120,deployments=0*,api_requests=1200*');
  });

  it('never lets a value break its line or its columns', () => {
    const line = usageLine(row({ slug: 'a\tb\nc', quotas: 'x\ty\rz' }));
    expect(line.split('\t')).toHaveLength(8);
    expect(line).not.toMatch(/[\n\r]/);
  });
});
