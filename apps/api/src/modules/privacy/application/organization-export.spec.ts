import { type DomainEvent, NotFoundError, Secret } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import type { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { TenantAccess } from '../../organizations/application/tenant-access';

import { ExportTooSoon } from './account-deletion';
import { OrganizationExport } from './organization-export';
import {
  EXPORT_RECORDS,
  type OrganizationDeletionStore,
  type OrganizationExportStore,
} from './ports';

const ORG = '01900000-0000-7000-8000-00000000000a';
const USER = '01900000-0000-7000-8000-00000000000c';
const NOW = new Date('2026-12-18T20:00:00Z');
const context = { userId: USER, securityVersion: 2, ip: '203.0.113.9', userAgent: 'spec' };

function setup(
  options: { audit?: number; lastExport?: Date | null; claim?: boolean; allowed?: boolean } = {},
) {
  const reads: string[] = [];
  const audit = Array.from({ length: options.audit ?? 0 }, (_, n) => ({
    id: String(n).padStart(8, '0'),
    action: 'fixture.recorded',
  }));
  const store: OrganizationExportStore = {
    page: (_organization, kind, after, limit) => {
      reads.push(`${kind}:${after ?? ''}:${String(limit)}`);
      if (kind === 'organization') return Promise.resolve(after ? [] : [{ id: ORG, slug: 'acme' }]);
      if (kind !== 'audit_event') return Promise.resolve([]);
      const from = after === undefined ? 0 : audit.findIndex((event) => event.id === after) + 1;
      return Promise.resolve(audit.slice(from, from + limit));
    },
    claimExport: () => Promise.resolve(options.claim ?? true),
    lastExport: () => Promise.resolve(options.lastExport ?? null),
  };
  const organizations = {
    tenant: <T>(_id: string, work: () => Promise<T>) => work(),
  } as unknown as OrganizationDeletionStore;
  const authority = {
    reauthenticated: <T>(
      _context: unknown,
      _password: Secret,
      _factor: unknown,
      operation: () => Promise<T>,
    ) => operation(),
  } as unknown as AccountMutationAuthority;
  const access = {
    require: () =>
      options.allowed === false ? Promise.reject(new NotFoundError('resource')) : Promise.resolve(),
  } as unknown as TenantAccess;
  const bus = new DomainEventBus();
  const events: DomainEvent[] = [];
  bus.subscribe((event) => {
    events.push(event);
    return Promise.resolve();
  });
  return {
    exports: new OrganizationExport(store, organizations, authority, access, bus),
    reads,
    events,
  };
}

async function collect(lines: AsyncGenerator<string>): Promise<string> {
  let text = '';
  for await (const piece of lines) text += piece;
  return text;
}

describe('OrganizationExport', () => {
  it('writes a header, then every kind of record in order, one JSON object a line', async () => {
    const { exports, reads } = setup({ audit: 3 });
    const text = await collect(exports.lines(ORG, NOW));
    const lines = text
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string });
    expect(lines.map((line) => line.type)).toEqual([
      'export',
      'organization',
      'audit_event',
      'audit_event',
      'audit_event',
    ]);
    expect(reads.map((read) => read.split(':')[0])).toEqual([...EXPORT_RECORDS]);
  });

  it('reads a large audit log a thousand records at a time', async () => {
    const { exports, reads } = setup({ audit: 2500 });
    const text = await collect(exports.lines(ORG, NOW));
    expect(text.split('\n').filter((line) => line.includes('audit_event'))).toHaveLength(2500);
    expect(reads.filter((read) => read.startsWith('audit_event'))).toEqual([
      'audit_event::1000',
      'audit_event:00000999:1000',
      'audit_event:00001999:1000',
    ]);
  });

  it('records an export once an hour, audited, and refuses an API token', async () => {
    const { exports, events } = setup({ lastExport: new Date(NOW.getTime() - 3_600_000) });
    await exports.authorize(context, ORG, new Secret('password'), {}, NOW);
    expect(events.map((event) => [event.type, event.organizationId])).toEqual([
      ['organization.exported', ORG],
    ]);
    const soon = setup({ lastExport: new Date(NOW.getTime() - 60_000) });
    await expect(
      soon.exports.authorize(context, ORG, new Secret('password'), {}, NOW),
    ).rejects.toBeInstanceOf(ExportTooSoon);
    await expect(
      setup({ claim: false }).exports.authorize(context, ORG, new Secret('password'), {}, NOW),
    ).rejects.toMatchObject({ code: 'export_too_soon' });
    await expect(
      setup({ allowed: false }).exports.authorize(context, ORG, new Secret('password'), {}, NOW),
    ).rejects.toMatchObject({ kind: 'not_found' });
    await expect(
      setup().exports.authorize(
        { ...context, apiCredential: { id: USER, value: new Secret('t') } },
        ORG,
        new Secret('password'),
        {},
        NOW,
      ),
    ).rejects.toMatchObject({ name: 'AuthenticationError' });
  });

  it('records the operator’s export with its actor', async () => {
    const { exports, events } = setup();
    await exports.recordForOperator(ORG, { kind: 'system' }, NOW);
    expect(events.map((event) => [event.type, event.actor])).toEqual([
      ['organization.exported', { kind: 'system' }],
    ]);
  });
});
