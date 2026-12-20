import { NotFoundError } from '@shipkeep/domain';
import { describe, expect, it } from 'vitest';

import type { ApplicationStore } from '../../apps/application/ports';
import type { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { ResourceSecurityContext } from '../../identity/application/resource-security-context';
import type { TenantAccess } from '../../organizations/application/tenant-access';

import type { LogVolume } from '../../quotas/application/log-volume';

import { LogsQueries } from './logs-queries';
import type { LogsStore, MetricsTargets, MetricsTransaction } from './ports';

const target = {
  organizationId: '019d0000-0000-7000-8000-00000000000a',
  projectId: '019d0000-0000-7000-8000-00000000000b',
  environmentId: '019d0000-0000-7000-8000-00000000000c',
};
const APP = '019d0000-0000-7000-8000-0000000000a1';
const DEPLOYMENT = '019d0000-0000-7000-8000-0000000000d1';
const STARTED = new Date('2026-11-24T11:20:00Z');
const DATABASE = '019d0000-0000-7000-8000-0000000000d2';
const targets = (started: Date | undefined, database = true) =>
  ({
    deploymentStart: () => Promise.resolve(started),
    databaseExists: () => Promise.resolve(database),
  }) as unknown as MetricsTargets;
const context = { userId: 'u', ip: '203.0.113.7' } as ResourceSecurityContext;
/** The organization never reached its log volume of the day (ADR 0037). */
const noGap = { gap: () => Promise.resolve(undefined) } as unknown as LogVolume;
const search = {
  text: 'x',
  from: new Date('2026-11-24T11:00:00Z'),
  to: new Date('2026-11-24T12:00:00Z'),
  limit: 10,
};

function service(
  options: {
    store?: LogsStore | null;
    app?: boolean;
    denied?: boolean;
    deployment?: boolean;
    database?: boolean;
  } = {},
) {
  return new LogsQueries(
    {
      run: (_c: unknown, work: () => Promise<unknown>) => work(),
    } as unknown as AccountMutationAuthority,
    {
      require: () =>
        options.denied ? Promise.reject(new NotFoundError('resource')) : Promise.resolve(),
    } as unknown as TenantAccess,
    {
      find: () => Promise.resolve(options.app === false ? undefined : { id: APP, ...target }),
    } as unknown as ApplicationStore,
    { runTenant: (_o: string, work: () => Promise<unknown>) => work() } as MetricsTransaction,
    options.store === undefined ? null : options.store,
    targets(options.deployment === false ? undefined : STARTED, options.database),
    noGap,
  );
}

describe('log searches', () => {
  it('reads the application lines, and drops what Shipkeep did not write', async () => {
    const asked: string[] = [];
    const store: LogsStore = {
      write: () => Promise.resolve(),
      query: (logsql) => {
        asked.push(logsql);
        return Promise.resolve([
          { _time: '2026-11-24T11:30:00Z', _msg: 'x happened', stream: 'stdout', instance: '1' },
          { foreign: true },
        ]);
      },
    };
    const answer = await service({ store }).search(context, target, APP, search);
    expect(answer).toEqual({
      kept: true,
      lines: [
        {
          time: '2026-11-24T11:30:00.000000000Z',
          stream: 'stdout',
          instance: 1,
          line: 'x happened',
          truncated: false,
        },
      ],
    });
    expect(asked[0]).toContain(`app="${APP}"`);
  });

  it("reads a managed database's lines alone, as an application's (ADR 0038)", async () => {
    const asked: string[] = [];
    const store: LogsStore = {
      write: () => Promise.resolve(),
      query: (logsql) => {
        asked.push(logsql);
        return Promise.resolve([
          { _time: '2026-11-24T11:30:00Z', _msg: 'x is ready', stream: 'stderr', instance: '0' },
        ]);
      },
    };
    const answer = await service({ store }).searchDatabase(context, target, DATABASE, search);
    expect(answer).toMatchObject({ kept: true, lines: [{ line: 'x is ready', stream: 'stderr' }] });
    expect(asked[0]).toContain(`db="${DATABASE}"`);
    expect(asked[0]).not.toContain('app=');
    for (const options of [{ database: false }, { denied: true }])
      await expect(
        service({ store, ...options }).searchDatabase(context, target, DATABASE, search),
      ).rejects.toBeInstanceOf(NotFoundError);
    expect(asked).toHaveLength(1);
  });

  it("marks the lines its organization's log volume of the day did not keep, when the search covers them (ADR 0037)", async () => {
    const store: LogsStore = { write: () => Promise.resolve(), query: () => Promise.resolve([]) };
    const gapping = (from: string, until: string) =>
      new LogsQueries(
        {
          run: (_c: unknown, work: () => Promise<unknown>) => work(),
        } as unknown as AccountMutationAuthority,
        { require: () => Promise.resolve() } as unknown as TenantAccess,
        { find: () => Promise.resolve({ id: APP, ...target }) } as unknown as ApplicationStore,
        { runTenant: (_o: string, work: () => Promise<unknown>) => work() } as MetricsTransaction,
        store,
        targets(STARTED),
        {
          gap: () => Promise.resolve({ from: new Date(from), until: new Date(until) }),
        } as unknown as LogVolume,
      );
    // The search covers 11:00 to 12:00.
    expect(
      (
        await gapping('2026-11-24T11:40:00Z', '2026-11-25T00:00:00Z').search(
          context,
          target,
          APP,
          search,
        )
      ).notKept,
    ).toEqual({ from: new Date('2026-11-24T11:40:00Z'), until: new Date('2026-11-25T00:00:00Z') });
    for (const [from, until] of [
      ['2026-11-24T12:00:00Z', '2026-11-25T00:00:00Z'],
      ['2026-11-23T20:00:00Z', '2026-11-24T00:00:00Z'],
    ] as const)
      expect(
        (await gapping(from, until).search(context, target, APP, search)).notKept,
      ).toBeUndefined();
  });

  it('says no logs are kept without a store, and refuses an unknown application or no permission', async () => {
    expect(await service().search(context, target, APP, search)).toEqual({
      kept: false,
      lines: [],
    });
    await expect(
      service({ app: false }).search(context, target, APP, search),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      service({ denied: true }).search(context, target, APP, search),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  // Issue #488: the account's lock and transaction are never held while the store answers, and
  // access is checked again before any line leaves.
  it('reads the store outside the account lock, and authorizes again before answering', async () => {
    let inside = 0;
    let runs = 0;
    const reads: number[] = [];
    let allowed = true;
    let revoke = true;
    const queries = new LogsQueries(
      {
        run: async (_c: unknown, work: () => Promise<unknown>) => {
          runs++;
          inside++;
          try {
            return await work();
          } finally {
            inside--;
          }
        },
      } as unknown as AccountMutationAuthority,
      {
        require: () =>
          allowed ? Promise.resolve() : Promise.reject(new NotFoundError('resource')),
      } as unknown as TenantAccess,
      { find: () => Promise.resolve({ id: APP, ...target }) } as unknown as ApplicationStore,
      { runTenant: (_o: string, work: () => Promise<unknown>) => work() } as MetricsTransaction,
      {
        write: () => Promise.resolve(),
        query: () => {
          reads.push(inside);
          // Access is withdrawn while the store answers, the first time.
          if (revoke) allowed = false;
          return Promise.resolve([
            { _time: '2026-11-24T11:30:00Z', _msg: 'x happened', stream: 'stdout', instance: '1' },
          ]);
        },
      },
      targets(STARTED),
      noGap,
    );
    await expect(queries.search(context, target, APP, search)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(reads).toEqual([0]);
    expect(runs).toBe(2);
    allowed = true;
    revoke = false;
    const answer = await queries.search(context, target, APP, search);
    // Allowed throughout? Then the lines come back: the second check passes.
    expect(answer.kept).toBe(true);
  });
});

describe('action output reads (ADR 0032)', () => {
  const now = new Date('2026-11-24T12:00:00Z');
  const line = (time: string, text: string, extra: Record<string, string> = {}) => ({
    _time: time,
    _msg: text,
    stream: 'build',
    instance: 'build',
    deployment: DEPLOYMENT,
    ...extra,
  });

  it("reads the deployment's lines from an hour before its start, and drops what is no build line", async () => {
    const asked: string[] = [];
    const store: LogsStore = {
      write: () => Promise.resolve(),
      query: (logsql) => {
        asked.push(logsql);
        return Promise.resolve([
          line('2026-11-24T11:21:00Z', '#1 [internal] load build definition'),
          line('2026-11-24T11:21:00Z', '#1 [internal] load build definition'),
          { ...line('2026-11-24T11:21:01Z', 'x'), stream: 'stdout' },
          { foreign: true },
        ]);
      },
    };
    const answer = await service({ store }).actionOutput(
      context,
      target,
      APP,
      DEPLOYMENT,
      'build',
      {
        to: now,
        limit: 500,
      },
    );
    expect(answer).toEqual({
      kept: true,
      lines: [
        {
          time: '2026-11-24T11:21:00.000000000Z',
          line: '#1 [internal] load build definition',
          truncated: false,
        },
      ],
    });
    expect(asked[0]).toContain(`deployment:="${DEPLOYMENT}"`);
    expect(asked[0]).toContain('_time:[2026-11-24T10:20:00.000Z, 2026-11-24T12:00:00.000Z]');
  });

  it("reads the release task's lines alone, and drops the build's", async () => {
    const asked: string[] = [];
    const store: LogsStore = {
      write: () => Promise.resolve(),
      query: (logsql) => {
        asked.push(logsql);
        return Promise.resolve([
          line('2026-11-24T11:21:00Z', '#1 [internal] load build definition'),
          line('2026-11-24T11:22:00Z', 'migration 0042 applied', {
            stream: 'release',
            instance: 'release',
          }),
        ]);
      },
    };
    const answer = await service({ store }).actionOutput(
      context,
      target,
      APP,
      DEPLOYMENT,
      'release',
      {
        to: now,
        limit: 500,
      },
    );
    expect(answer).toEqual({
      kept: true,
      lines: [
        {
          time: '2026-11-24T11:22:00.000000000Z',
          line: 'migration 0042 applied',
          truncated: false,
        },
      ],
    });
    expect(asked[0]).toContain('instance="release",stream="release"}');
    expect(asked[0]).toContain(`deployment:="${DEPLOYMENT}"`);
  });

  it('reads on from the exact time of the last line a live view has', async () => {
    const asked: string[] = [];
    const store: LogsStore = {
      write: () => Promise.resolve(),
      query: (logsql) => {
        asked.push(logsql);
        return Promise.resolve([]);
      },
    };
    await service({ store }).actionOutput(context, target, APP, DEPLOYMENT, 'build', {
      from: new Date('2026-11-24T11:30:00.123Z'),
      fromExact: '2026-11-24T11:30:00.123456789Z',
      to: now,
      limit: 500,
    });
    expect(asked[0]).toContain('_time:[2026-11-24T11:30:00.123456789Z, ');
  });

  it('refuses a deployment of another application, an unknown application or no permission, and says no logs are kept without a store', async () => {
    const read = (options: Parameters<typeof service>[0]) =>
      service(options).actionOutput(context, target, APP, DEPLOYMENT, 'build', {
        to: now,
        limit: 500,
      });
    expect(await read({})).toEqual({ kept: false, lines: [] });
    for (const options of [{ deployment: false }, { app: false }, { denied: true }])
      await expect(read(options)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('authorizes again before the lines leave', async () => {
    let allowed = true;
    const store: LogsStore = {
      write: () => Promise.resolve(),
      query: () => {
        allowed = false;
        return Promise.resolve([line('2026-11-24T11:21:00Z', 'secret step')]);
      },
    };
    const queries = new LogsQueries(
      {
        run: (_c: unknown, work: () => Promise<unknown>) => work(),
      } as unknown as AccountMutationAuthority,
      {
        require: () =>
          allowed ? Promise.resolve() : Promise.reject(new NotFoundError('resource')),
      } as unknown as TenantAccess,
      { find: () => Promise.resolve({ id: APP, ...target }) } as unknown as ApplicationStore,
      { runTenant: (_o: string, work: () => Promise<unknown>) => work() } as MetricsTransaction,
      store,
      targets(STARTED),
      noGap,
    );
    await expect(
      queries.actionOutput(context, target, APP, DEPLOYMENT, 'build', { to: now, limit: 500 }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
