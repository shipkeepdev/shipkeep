import type { ShipkeepConfig } from '@shipkeep/config-schema';

import {
  assertDatabasesRun,
  databasesRefusal,
  reachesDatabases,
  type ReferencedDatabase,
} from './databases';

const config = (...refs: string[]): ShipkeepConfig => ({
  version: 1,
  name: 'billing',
  build: { type: 'image', image: 'nginx' },
  run: { port: 80 },
  databases: refs.map((ref, index) => ({ ref, env: `URL_${String(index)}` })),
});
const database = (
  name: string,
  overrides: Partial<ReferencedDatabase> = {},
): ReferencedDatabase => ({
  name,
  state: 'running',
  nodeId: 'n1',
  serverName: 'edge-1',
  serverRemoved: false,
  allocationId: `allocation-${name}`,
  ...overrides,
});
const nowhere = () => false;

describe('the databases a configuration refers to (ADR 0038)', () => {
  it('are there and run, or the deployment is refused with the reason', () => {
    const refusal = (refs: string[], existing: ReferencedDatabase[]) => {
      try {
        assertDatabasesRun(config(...refs), existing);
        return undefined;
      } catch (error: unknown) {
        const { code, message, details } = error as Record<'code' | 'message' | 'details', unknown>;
        return [code, message, details];
      }
    };
    expect(refusal([], [])).toBeUndefined();
    expect(refusal(['main', 'main'], [database('main')])).toBeUndefined();
    // A rotation leaves it running: the deployments it asks for are refused no more than others.
    expect(refusal(['main'], [database('main', { state: 'rotating' })])).toBeUndefined();
    expect(refusal(['main', 'audit', 'audit'], [database('main')])).toEqual([
      'databases_missing',
      'The configuration refers to audit, and the environment has no such database. Create it, then deploy.',
      { missing: ['audit'] },
    ]);
    expect(
      refusal(
        ['main', 'audit'],
        [
          database('main', { state: 'stopped' }),
          database('audit', { serverRemoved: true }),
          // Not referred to: its state does not matter.
          database('other', { state: 'failed' }),
        ],
      ),
    ).toEqual([
      'databases_not_running',
      'The configuration refers to main, which is stopped, and audit, whose server was removed. Deploy once it runs.',
      { databases: ['main', 'audit'] },
    ]);
  });

  it('are reached from their own server, and from others on the private network with them', () => {
    const routed = { kind: 'routed', block: '10.216.8.0/24', freeAddresses: 5 } as const;
    const node = (id: string, agent = '0.1.0') => ({ id, facts: { agent_version: agent } });
    const everywhere = () => true;
    const main = [database('main')];
    expect(reachesDatabases(node('n1'), { kind: 'plain' }, main, nowhere)).toBe(true);
    expect(reachesDatabases(node('n2'), routed, main, everywhere)).toBe(true);
    // The database is not on the private network, the server is not, or its agent would leave the
    // password in the logs.
    expect(reachesDatabases(node('n2'), routed, main, nowhere)).toBe(false);
    expect(reachesDatabases(node('n2'), { kind: 'plain' }, main, everywhere)).toBe(false);
    expect(reachesDatabases(node('n2'), undefined, main, everywhere)).toBe(false);
    expect(reachesDatabases(node('n2', '0.1.0-beta.3'), routed, main, everywhere)).toBe(false);
    // Every one of them, not only the first.
    const both = [...main, database('audit', { nodeId: 'n2' })];
    expect(reachesDatabases(node('n1'), { kind: 'plain' }, both, nowhere)).toBe(false);
    expect(reachesDatabases(node('n3'), undefined, [], nowhere)).toBe(true);
  });

  it('say why their server cannot take the application, or that no server has them all', () => {
    const refusal = (
      databases: ReferencedDatabase[],
      rejections: Parameters<typeof databasesRefusal>[2],
      routed: (one: ReferencedDatabase) => boolean = nowhere,
    ) => databasesRefusal(databases, routed, rejections, (why) => `because of ${why}`);
    const main = [database('main')];
    const on = (why: string) =>
      `This application refers to main on edge-1. Without the private network it runs only there, and that server cannot take it now: ${why}.`;
    expect(refusal(main, { 'edge-1': 'memory', 'edge-2': 'databases' })).toBe(
      on('not enough free memory'),
    );
    expect(refusal(main, { 'edge-1': 'volume' })).toBe(
      on('the volumes of the application are on another one'),
    );
    expect(refusal(main, { 'edge-1': 'labels' })).toBe(on('because of labels'));
    expect(refusal(main, {})).toBe(on('it runs no application'));
    expect(refusal([...main, database('audit')], { 'edge-1': 'cpu' })).toMatch(
      /^This application refers to main and audit on edge-1\./,
    );
    expect(refusal([...main, database('audit', { nodeId: 'n2', serverName: 'edge-2' })], {})).toBe(
      'This application refers to databases of different servers (main on edge-1, audit on edge-2), and without the private network no server reaches them all.',
    );
    // Through the private network, the databases decide nothing.
    expect(refusal(main, { 'edge-1': 'memory' }, () => true)).toBeUndefined();
    expect(refusal([], {})).toBeUndefined();
  });
});
