import { type DatabaseServer, placeDatabase } from './database-placement';

const GiB = 2 ** 30;
const server = (name: string, overrides: Partial<DatabaseServer> = {}): DatabaseServer => ({
  name,
  status: 'ready',
  architecture: 'amd64',
  labels: {},
  capacity: { cpuMillis: 4000, memoryBytes: 8 * GiB },
  reserved: { cpuMillis: 0, memoryBytes: 0 },
  usedPorts: [],
  apps: [],
  volumes: [],
  diskFreeBytes: 100 * GiB,
  runsDatabases: true,
  ...overrides,
});
const database = { id: 'd1', cpuMillis: 1000, memoryBytes: GiB, diskBytes: 10 * GiB };
const refusal = (servers: DatabaseServer[], given?: string) => {
  try {
    return placeDatabase(database, servers, given);
  } catch (error: unknown) {
    const { code, message, details } = error as {
      code: string;
      message: string;
      details?: Readonly<Record<string, unknown>>;
    };
    return { code, message, servers: details?.['servers'] };
  }
};

describe('the server of a new database (ADR 0038)', () => {
  it('is the least loaded one that can take it, or the one given', () => {
    const busy = server('edge-1', { reserved: { cpuMillis: 0, memoryBytes: 4 * GiB } });
    expect(placeDatabase(database, [busy, server('edge-2')])).toBe('edge-2');
    expect(placeDatabase(database, [busy, server('edge-2')], 'edge-1')).toBe('edge-1');
  });

  it('has room for its disk, what its container writes and the margin', () => {
    // 10 GiB, 1 GiB and 2 GiB.
    expect(placeDatabase(database, [server('edge-1', { diskFreeBytes: 13 * GiB })])).toBe('edge-1');
    expect(refusal([server('edge-1', { diskFreeBytes: 13 * GiB - 1 })])).toMatchObject({
      code: 'database_not_placed',
      message: expect.stringMatching(/edge-1 does not have enough disk space/) as string,
    });
  });

  it('is not where the volumes of applications were promised the room (ADR 0038)', () => {
    const promised = server('edge-1', { diskFreeBytes: 50 * GiB, diskReservedBytes: 40 * GiB });
    expect(refusal([promised])).toMatchObject({
      code: 'database_not_placed',
      message: expect.stringMatching(/edge-1 does not have enough disk space/) as string,
    });
    expect(placeDatabase(database, [promised, server('edge-2')])).toBe('edge-2');
    // One of them already takes more than it was promised: nobody knows where it stops.
    expect(refusal([server('edge-1', { volumeOverSize: true })])).toMatchObject({
      code: 'database_not_placed',
    });
  });

  it('never has an agent too old for it, which is named', () => {
    const old = server('edge-1', { runsDatabases: false });
    expect(refusal([old, server('edge-2')])).toBe('edge-2');
    expect(refusal([old])).toMatchObject({
      code: 'agent_upgrade_required',
      message: expect.stringMatching(/agent of edge-1 is too old/) as string,
    });
    expect(refusal([old, server('edge-2')], 'edge-1')).toMatchObject({
      code: 'agent_upgrade_required',
    });
    expect(refusal([old, server('edge-2', { status: 'down' })])).toEqual({
      code: 'database_not_placed',
      message:
        'No server can run this database: edge-2 is not ready; edge-1 has an agent too old to run databases: upgrade it.',
      // For an interface that says it in its own words.
      servers: [
        { name: 'edge-2', reason: 'not_ready' },
        { name: 'edge-1', reason: 'agent_too_old' },
      ],
    });
    expect(refusal([old])).toMatchObject({
      servers: [{ name: 'edge-1', reason: 'agent_too_old' }],
    });
  });

  it('is one whose machine the engine runs on, and the others say what they lack', () => {
    const why = 'has a processor without AVX, which MongoDB needs';
    const old = server('edge-1', { unfit: { reason: 'processor', why } });
    expect(refusal([old, server('edge-2')])).toBe('edge-2');
    for (const given of [undefined, 'edge-1'])
      expect(refusal([old], given)).toEqual({
        code: 'database_not_placed',
        message: `No server can run this database: edge-1 ${why}.`,
        servers: [{ name: 'edge-1', reason: 'processor' }],
      });
    // Each with its own reason, however empty it is.
    expect(
      refusal([
        old,
        server('edge-2', { status: 'down' }),
        server('edge-3', { runsDatabases: false }),
      ]),
    ).toEqual({
      code: 'database_not_placed',
      message: `No server can run this database: edge-2 is not ready; edge-1 ${why}; edge-3 has an agent too old to run databases: upgrade it.`,
      servers: [
        { name: 'edge-2', reason: 'not_ready' },
        { name: 'edge-1', reason: 'processor' },
        { name: 'edge-3', reason: 'agent_too_old' },
      ],
    });
  });

  it('says so when there is none', () => {
    expect(refusal([])).toMatchObject({
      code: 'database_not_placed',
      message: expect.stringMatching(/add one on the Servers page/) as string,
    });
  });
});
