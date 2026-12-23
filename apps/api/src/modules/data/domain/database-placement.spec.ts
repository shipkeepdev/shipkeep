import type { DatabaseSize } from './database';
import { assertRoomToGrow, type DatabaseServer, placeDatabase } from './database-placement';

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

describe('the room a database grows in (#814)', () => {
  /** Its own gigabyte of memory is among what its server has reserved. */
  const full = (overrides: Partial<DatabaseServer> = {}) =>
    server('edge-1', {
      reserved: { cpuMillis: 3000, memoryBytes: 7 * GiB },
      diskFreeBytes: 20 * GiB,
      ...overrides,
    });
  const grow = (
    change: Partial<DatabaseSize>,
    on: DatabaseServer | null = full(),
    usedBytes: number | null = 4 * GiB,
  ) => {
    try {
      const volume = { id: 'v1', usedBytes };
      assertRoomToGrow(database, { ...database, ...change }, volume, on ?? undefined, 'edge-1');
      return 'fits';
    } catch (error: unknown) {
      const { code, details } = error as { code: string; details: { servers: unknown } };
      expect(code).toBe('database_not_placed');
      return details.servers;
    }
  };
  const refused = (reason: string) => [{ name: 'edge-1', reason }];

  it('is what its server has left, and what it already has there', () => {
    expect(grow({ memoryBytes: 2 * GiB })).toBe('fits');
    expect(grow({ memoryBytes: 2 * GiB + 1 })).toEqual(refused('memory'));
    // At most the CPU of its server, whatever its neighbours use.
    expect(grow({ cpuMillis: 4000 })).toBe('fits');
    expect(grow({ cpuMillis: 4001 })).toEqual(refused('cpu'));
  });

  it('is, in CPU, a quarter of its limit beside those of its neighbours (ADR 0041)', () => {
    // 14 CPUs of limits on a server of four, its own among them: 13 for the others, of 16.
    const busy = full({ reserved: { cpuMillis: 14_000, memoryBytes: 2 * GiB } });
    expect(grow({ cpuMillis: 3000 }, busy)).toBe('fits');
    expect(grow({ cpuMillis: 3001 }, busy)).toEqual(refused('cpu'));
  });

  it('is, on the disk, what its volume did not have, and nothing for its container', () => {
    // 20 GiB free, 2 of margin, and what the volumes there have not used yet, its own 6 included.
    const promised = { diskReservedBytes: 10 * GiB };
    expect(grow({ diskBytes: 18 * GiB }, full(promised))).toBe('fits');
    expect(grow({ diskBytes: 18 * GiB + 1 }, full(promised))).toEqual(refused('disk'));
    // Another container writes a layer of its own.
    expect(grow({ diskBytes: 18 * GiB, cpuMillis: 2000 }, full(promised))).toEqual(refused('disk'));
    // Never measured: all of it is still promised.
    expect(grow({ diskBytes: 18 * GiB }, full(promised), null)).toBe('fits');
  });

  it('is given to one past its size, which is what reopens its server', () => {
    const closed = full({ volumeOverSize: true });
    expect(grow({ diskBytes: 16 * GiB }, closed, 12 * GiB)).toBe('fits');
    expect(grow({ memoryBytes: 2 * GiB }, closed, 12 * GiB)).toBe('fits');
  });

  it('is asked of a server that answers, and never to give some back', () => {
    const away = full({ status: 'down' });
    expect(grow({ diskBytes: 11 * GiB }, away)).toEqual(refused('not_ready'));
    expect(grow({ memoryBytes: GiB / 2, diskBytes: 5 * GiB }, away)).toBe('fits');
    const over = full({ reserved: { cpuMillis: 9000, memoryBytes: 9 * GiB }, diskFreeBytes: 0 });
    expect(grow({ cpuMillis: 500 }, over)).toBe('fits');
    expect(grow({ cpuMillis: 2000 }, null)).toEqual(refused('not_allowed'));
  });
});
