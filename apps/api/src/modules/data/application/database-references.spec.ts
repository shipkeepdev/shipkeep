import type { ShipkeepConfig } from '@shipkeep/config-schema';
import { Secret } from '@shipkeep/domain';

import { DatabaseReferences } from './database-references';
import type { DatabaseLogin, DatabaseLoginStore, DatabaseStore, StoredDatabase } from './ports';

const environment = { organizationId: 'o1', projectId: 'p1', environmentId: 'e1' };
const config = (...databases: { ref: string; env: string }[]): ShipkeepConfig => ({
  version: 1,
  name: 'billing',
  build: { type: 'image', image: 'nginx' },
  run: { port: 80 },
  databases,
});
const stored = (name: string) =>
  ({
    database: { ...environment, id: `id-${name}`, name, engine: 'postgresql', state: 'running' },
    place: { allocationId: `a-${name}`, nodeId: 'n1', nodeName: 'edge-1', nodeRemoved: false },
    observed: null,
  }) as unknown as StoredDatabase;
const login = (password: string, retiredAt: Date | null = null): DatabaseLogin => ({
  name: 'app',
  password: new Secret(password),
  givenFrom: new Date(0),
  retiredAt,
});

function references(logins: Record<string, DatabaseLogin[]> = {}) {
  let reads = 0;
  const store = {
    named: (_environment: unknown, names: readonly string[]) => {
      reads++;
      return Promise.resolve(
        ['main', 'audit', 'other'].filter((name) => names.includes(name)).map(stored),
      );
    },
  } as unknown as DatabaseStore;
  const loginStore = {
    list: ({ databaseId }: { databaseId: string }) => Promise.resolve(logins[databaseId] ?? []),
  } as unknown as DatabaseLoginStore;
  return { subject: new DatabaseReferences(store, loginStore), reads: () => reads };
}

describe('the databases of a configuration (ADR 0038)', () => {
  it('are those it names, with where they run', async () => {
    const { subject, reads } = references();
    const found = await subject.of(
      environment,
      config({ ref: 'main', env: 'A' }, { ref: 'gone', env: 'B' }),
    );
    expect(found).toEqual([
      {
        name: 'main',
        state: 'running',
        nodeId: 'n1',
        serverName: 'edge-1',
        serverRemoved: false,
        allocationId: 'a-main',
      },
    ]);
    // An application without databases costs no query.
    expect(await subject.of(environment, config())).toEqual([]);
    expect(reads()).toBe(1);
  });

  it('give each variable the login in use, not one a rotation retired', async () => {
    const { subject } = references({
      'id-main': [login('old', new Date(0)), login('current')],
      'id-audit': [login('audited')],
    });
    const connections = await subject.connections(
      environment,
      config({ ref: 'main', env: 'A' }, { ref: 'main', env: 'B' }, { ref: 'audit', env: 'C' }),
      'prod.shop.internal',
    );
    expect([...connections].map(([env, url]) => [env, url.expose()])).toEqual([
      ['A', 'postgresql://app:current@main.prod.shop.internal:5432/app'],
      ['B', 'postgresql://app:current@main.prod.shop.internal:5432/app'],
      ['C', 'postgresql://app:audited@audit.prod.shop.internal:5432/app'],
    ]);
  });

  it('give no container a login the engine may not know yet', async () => {
    const pending = { ...login('pending'), givenFrom: null };
    const { subject } = references({ 'id-main': [pending, login('current')] });
    const connections = await subject.connections(
      environment,
      config({ ref: 'main', env: 'A' }),
      'prod.shop.internal',
    );
    expect(connections.get('A')?.expose()).toContain(':current@');
  });

  it('refuse a container whose database, or its login, is gone', async () => {
    const { subject } = references();
    for (const ref of ['gone', 'main'])
      await expect(
        subject.connections(environment, config({ ref, env: 'A' }), 'prod.shop.internal'),
      ).rejects.toMatchObject({ code: 'databases_missing', details: { missing: [ref] } });
  });
});
