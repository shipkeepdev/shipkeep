import type { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { ApiTokenLabels } from '../../identity/application/api-token-labels';
import type { TenantAccess } from '../../organizations/application/tenant-access';
import type { AuditRecord } from '../domain/audit-record';

import type { AuditEventReader } from './audit-event-reader';
import { AuditQueries } from './audit-queries';

const TOKEN = '0190f5a8-7b1c-7e2d-8f3a-000000000001';
const GONE = '0190f5a8-7b1c-7e2d-8f3a-000000000002';
const record = (actorKind: AuditRecord['actorKind'], actorId: string | null): AuditRecord => ({
  id: 'event',
  organizationId: 'organization',
  actorKind,
  actorId,
  ip: null,
  through: null,
  action: 'deployment.created',
  targetType: 'deployment',
  targetId: 'target',
  metadata: {},
  createdAt: new Date(0),
});

describe('the token that acted, as the audit log names it', () => {
  it('is looked up once for all its events, and never for another actor', async () => {
    const records = [
      record('api_token', TOKEN),
      record('api_token', TOKEN),
      // Gone with its account.
      record('api_token', GONE),
      // Not an identifier the database would take.
      record('api_token', 'x'),
      // The same identifier under another kind names no token.
      record('user', TOKEN),
      record('system', null),
    ];
    const asked: string[][] = [];
    const label = { name: 'Release job', userId: 'owner' };
    const queries = new AuditQueries(
      { page: () => Promise.resolve(records) } as unknown as AuditEventReader,
      {
        of: (ids) => {
          asked.push([...ids]);
          return Promise.resolve(new Map([[TOKEN, label]]));
        },
      } satisfies ApiTokenLabels,
      {
        run: (_context: unknown, operation: () => Promise<unknown>) => operation(),
      } as unknown as AccountMutationAuthority,
      { require: () => Promise.resolve() } as unknown as TenantAccess,
    );
    const context = { userId: 'owner' } as Parameters<AuditQueries['page']>[0];
    const lines = await queries.page(context, 'organization', {}, undefined, 100);
    expect(lines.map(({ token }) => token)).toEqual([label, label, null, null, null, null]);
    expect((await queries.export(context, 'organization', {})).events).toEqual(lines);
    expect(asked).toEqual([
      [TOKEN, GONE],
      [TOKEN, GONE],
    ]);
  });
});
