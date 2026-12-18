import type { OrganizationSuspension } from '@shipkeep/domain';

import { OperatorReports } from './operator-reports';
import type { OperatorReportStore, SystemEvent } from './ports';

const NOW = new Date('2026-12-18T20:00:00Z');
const none: OrganizationSuspension = { reason: null, withAccount: null };

describe("the operator's reports (ADR 0037, section 5)", () => {
  it('counts every organization in the same 24 hours, ending when the report started', async () => {
    const windows: [string, Date, Date][] = [];
    const store = {
      organizations: () =>
        Promise.resolve([
          { id: 'a', slug: 'a', suspension: none },
          { id: 'b', slug: 'b', suspension: none },
        ]),
      usage: (id: string, since: Date, until: Date) => {
        windows.push([id, since, until]);
        return Promise.resolve({ servers: 1, deployments: 2 });
      },
    } as unknown as OperatorReportStore;
    await new OperatorReports(store).usage(undefined, NOW);
    const since = new Date('2026-12-17T20:00:00Z');
    expect(windows).toEqual([
      ['a', since, NOW],
      ['b', since, NOW],
    ]);
  });

  it('reads the system audit in time order, page by page, from the last time and id', async () => {
    const event = (id: string, at: string): SystemEvent => ({
      id,
      createdAt: new Date(at),
      actorKind: 'operator',
      actorId: null,
      ip: null,
      action: 'identity.suspended',
      targetType: 'user',
      targetId: id,
      metadata: {},
    });
    const pages = [
      Array.from({ length: 500 }, (_, index) => event(`e${String(index)}`, '2026-12-18T10:00:00Z')),
      [event('later', '2026-12-18T11:00:00Z')],
    ];
    const cursors: unknown[] = [];
    const store = {
      systemEvents: (_since: Date | undefined, after: unknown) => {
        cursors.push(after);
        return Promise.resolve(pages.shift() ?? []);
      },
    } as unknown as OperatorReportStore;
    const read: string[] = [];
    for await (const found of new OperatorReports(store).systemEvents()) read.push(found.id);
    expect(read).toHaveLength(501);
    expect(cursors).toEqual([
      undefined,
      { createdAt: new Date('2026-12-18T10:00:00Z'), id: 'e499' },
    ]);
  });
});
