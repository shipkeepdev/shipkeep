import { ServiceUnavailableException } from '@nestjs/common';
import { ConflictError, NotFoundError, Secret } from '@shipkeep/domain';
import { describe, expect, it } from 'vitest';

import { memoryOperations } from '../../../testing/memory-operations';
import type { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { DurableReplay } from '../../identity/application/durable-replay';
import { AuthenticationError } from '../../identity/domain/identity-policy';
import { ChangeLookupIncomplete, ChangePartlyWritten } from '../../git/domain/github-api';
import type { TenantAccess } from '../../organizations/application/tenant-access';
import { configFileChanged } from '../domain/config-file';

import { ConfigChangeOperation } from './config-change-operation';
import type {
  ApplicationStore,
  ApplicationTransaction,
  RepositorySource,
  WriteFence,
  WrittenConfigChange,
} from './ports';
import { RepositoryConfigs } from './repository-configs';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const APPLICATION = '0190f5a8-7b1c-7e2d-8f3a-0000000000dd';
const USER = '0190f5a8-7b1c-7e2d-8f3a-0000000000ee';
const TEXT = 'version: 1\nname: web\nbuild:\n  type: dockerfile\nrun:\n  port: 3000\n';
const BLOB = 'b'.repeat(40);
const HEAD = 'a'.repeat(40);
const target = {
  organizationId: ORG,
  projectId: '0190f5a8-7b1c-7e2d-8f3a-0000000000bb',
  environmentId: '0190f5a8-7b1c-7e2d-8f3a-0000000000cc',
};
const PULL: WrittenConfigChange = {
  via: 'pull_request',
  commitSha: 'c'.repeat(40),
  url: 'https://github.com/acme-corp/web/pull/3',
  number: 3,
  branch: 'shipkeep/config-0123456789abcdef',
};
/** The request's credential: it must never reach an operation, an event or an answer. */
const SESSION = 'sk_test_fake_session_token_never_stored';
const context = {
  userId: USER,
  securityVersion: 1,
  ip: '203.0.113.7',
  userAgent: 'test',
  session: { token: new Secret(SESSION) },
};
const document = (replicas = 2) => ({
  version: 1,
  name: 'web',
  build: { type: 'dockerfile' },
  run: { port: 3000 },
  scale: { replicas },
});
const replay = (request = 'd'.repeat(64)): DurableReplay => ({
  key: 'e'.repeat(64),
  request,
  replayed: false,
});

/**
 * The world of one Git application. `deny` refuses the authorization checks whose number it holds:
 * the request's (1), its intent's (2), then each attempt's. From the `relocatedFrom`-th time it is
 * read, the application follows another branch.
 */
function world(
  options: {
    auditFails?: () => boolean;
    /** The file's blob when the branch moved on: given, or read at each request. */
    moved?: string | (() => string | undefined);
    earlier?: WrittenConfigChange;
    write?: (fence: WriteFence | undefined) => Promise<WrittenConfigChange>;
    lookup?: () => Promise<WrittenConfigChange | undefined>;
    deny?: (check: number) => boolean;
    sessionEnded?: boolean;
    relocatedFrom?: number;
  } = {},
) {
  const writes: { changeId: string; text: string; fence: boolean }[] = [];
  const reads: string[] = [];
  const lookups: (string | undefined)[] = [];
  const sinces: (Date | undefined)[] = [];
  const sessions: number[] = [];
  let checks = 0;
  let found = 0;
  const application = {
    id: APPLICATION,
    organizationId: ORG,
    projectId: target.projectId,
    environmentId: target.environmentId,
    name: 'web',
    repository: {
      installationId: 1,
      repositoryId: 2,
      fullName: 'acme-corp/web',
      branch: 'main',
      configPath: 'shipkeep.yml',
      commitSha: HEAD,
    },
  };
  const store = {
    find: () => {
      found++;
      return Promise.resolve(
        options.relocatedFrom !== undefined && found >= options.relocatedFrom
          ? { ...application, repository: { ...application.repository, branch: 'release' } }
          : application,
      );
    },
    writeMode: () => Promise.resolve('pull_request' as const),
    hasBackupTarget: () => Promise.resolve(true),
  } as unknown as ApplicationStore;
  const repositories = {
    readForChange: () => {
      reads.push('file');
      return Promise.resolve({
        fullName: 'acme-corp/web',
        commitSha: HEAD,
        text: TEXT,
        blobSha: (typeof options.moved === 'function' ? options.moved() : options.moved) ?? BLOB,
      });
    },
    writeConfig: async (
      _org: string,
      _location: unknown,
      change: { changeId: string; text: string },
      fence?: WriteFence,
    ) => {
      writes.push({ changeId: change.changeId, text: change.text, fence: fence !== undefined });
      return options.write ? options.write(fence) : PULL;
    },
    writtenChange: (
      _org: string,
      _location: unknown,
      _changeId: string,
      base?: string,
      since?: Date,
    ) => {
      lookups.push(base);
      sinces.push(since);
      return options.lookup ? options.lookup() : Promise.resolve(options.earlier);
    },
  } as unknown as RepositorySource;
  const transaction = {
    runTenant: (_org: string, work: () => Promise<unknown>) => work(),
  } as unknown as ApplicationTransaction;
  const accounts = {
    run: (given: { userId: string; securityVersion: number }, work: () => Promise<unknown>) => {
      // An attempt acts for who asked, the intent's actor, and no one else.
      expect([given.userId, given.securityVersion]).toEqual([USER, 1]);
      return work();
    },
    assertSessionLive: (given: { session?: { token: Secret } }) => {
      if (!given.session) return Promise.resolve();
      expect(given.session.token.expose()).toBe(SESSION);
      sessions.push(checks);
      return options.sessionEnded ? Promise.reject(new AuthenticationError()) : Promise.resolve();
    },
  } as unknown as AccountMutationAuthority;
  const access = {
    require: () => {
      checks++;
      return options.deny?.(checks)
        ? Promise.reject(new NotFoundError('resource'))
        : Promise.resolve();
    },
  } as unknown as TenantAccess;
  const memory = memoryOperations({ failingAudit: () => options.auditFails?.() ?? false });
  const changes = new ConfigChangeOperation(
    store,
    transaction,
    accounts,
    access,
    repositories,
    memory.operations,
  );
  changes.onModuleInit();
  const configs = new RepositoryConfigs(
    store,
    transaction,
    accounts,
    access,
    'cp.example.com',
    repositories,
    memory.operations,
    changes,
  );
  return {
    configs,
    memory,
    writes,
    reads,
    lookups,
    sinces,
    sessions,
    only: () => {
      expect(memory.rows.size).toBe(1);
      const [row] = memory.rows.values();
      return row;
    },
  };
}

describe('a change written to its repository as a durable operation (#600)', () => {
  it('records the change, writes it once and audits it once, naming who asked', async () => {
    const w = world();
    expect(await w.configs.change(context, target, APPLICATION, document(), BLOB)).toEqual(PULL);
    expect(w.writes).toHaveLength(1);
    expect(w.writes[0]?.text).toContain('replicas: 2');
    // Written under the attempt's fence.
    expect(w.writes[0]?.fence).toBe(true);
    const row = w.only();
    expect(row).toMatchObject({
      kind: 'repository_config_change',
      applicationId: APPLICATION,
      state: 'completed',
      result: PULL,
    });
    // No credential in the operation: who asked, never how they proved it.
    expect(JSON.stringify(row)).not.toContain(SESSION);
    expect(row.intent).toMatchObject({
      actor: { userId: USER, securityVersion: 1, ip: '203.0.113.7' },
      base: HEAD,
      blobSha: BLOB,
      mode: 'pull_request',
    });
    expect(w.memory.events.map((event) => [event.type, event.actor, event.payload])).toEqual([
      [
        'application.config_written',
        { kind: 'user', id: USER, ip: '203.0.113.7' },
        expect.objectContaining({
          repository: 'acme-corp/web',
          fromCommit: HEAD,
          via: 'pull_request',
          pullRequest: 3,
          operationId: row.id,
        }),
      ],
    ]);
    expect(JSON.stringify(w.memory.events)).not.toContain(SESSION);
    // The first attempt checked the request's session before it wrote, and the answer after.
    expect(w.sessions).toHaveLength(2);
  });

  it('names a change after what it asks for, so that sending it again finds it', async () => {
    const w = world();
    await w.configs.change(context, target, APPLICATION, document(), BLOB);
    await w.configs.change(context, target, APPLICATION, document(), BLOB);
    await w.configs.change(context, target, APPLICATION, document(3), BLOB);
    const [first, again, other] = w.writes.map((write) => write.changeId);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(again).toBe(first);
    expect(other).not.toBe(first);
  });

  it('leaves a change written but not audited to recovery, which audits it once, without the user', async () => {
    let down = true;
    const w = world({ auditFails: () => down });
    await expect(
      w.configs.change(context, target, APPLICATION, document(), BLOB),
    ).rejects.toMatchObject({ kind: 'unavailable', code: 'config_written_unrecorded' });
    const row = w.only();
    expect(row.state).toBe('applied');
    expect(w.memory.scheduled).toEqual([row.id]);
    down = false;
    // Recovery: no request, no session; it completes what was written, and writes nothing again.
    expect((await w.memory.operations.run(ORG, row.id)).state).toBe('completed');
    expect(w.writes).toHaveLength(1);
    expect(w.memory.events.map((event) => event.type)).toEqual(['application.config_written']);
    expect((await w.memory.operations.run(ORG, row.id)).state).toBe('completed');
    expect(w.memory.events).toHaveLength(1);
  });

  it('finds what an attempt wrote before its answer was lost, rather than write it again', async () => {
    let calls = 0;
    const w = world({
      // GitHub took the change, then its answer never came.
      write: () => {
        calls++;
        return Promise.reject(new ServiceUnavailableException('GitHub could not be reached.'));
      },
      lookup: () => Promise.resolve(calls > 0 ? PULL : undefined),
    });
    await expect(
      w.configs.change(context, target, APPLICATION, document(), BLOB),
    ).rejects.toMatchObject({ code: 'config_written_unrecorded' });
    // Its claim let go at once: GitHub refuses the same change twice by itself.
    expect(w.only()).toMatchObject({ state: 'pending', attempts: 1, claimedUntil: null });
    expect((await w.memory.operations.run(ORG, w.only().id)).state).toBe('completed');
    expect(w.writes).toHaveLength(1);
    // The second attempt looked for it among the commits since the change's base first.
    expect(w.lookups).toEqual([HEAD]);
    expect(w.memory.events).toHaveLength(1);
  });

  it('abandons a change GitHub refused before anything was written, audited as failed, with its refusal', async () => {
    const w = world({ write: () => Promise.reject(configFileChanged()) });
    await expect(
      w.configs.change(context, target, APPLICATION, document(), BLOB, replay()),
    ).rejects.toMatchObject({ code: 'config_file_changed' });
    const row = w.only();
    expect(row.state).toBe('abandoned');
    // It looked whether another request wrote the same change first: none did.
    expect(w.lookups).toEqual([HEAD]);
    expect(w.memory.events.map((event) => [event.type, event.payload])).toEqual([
      [
        'application.config_write_failed',
        expect.objectContaining({ code: 'config_file_changed', operationId: row.id }),
      ],
    ]);
    // Its key is free again: a retry is a new request.
    await expect(
      w.configs.change(context, target, APPLICATION, document(), BLOB, replay()),
    ).rejects.toMatchObject({ code: 'config_file_changed' });
    expect(w.memory.rows.size).toBe(2);
  });

  it('never takes an answer that could not be had for a refusal: the change stays to recover', async () => {
    const w = world({ write: () => Promise.reject(new ChangeLookupIncomplete()) });
    await expect(
      w.configs.change(context, target, APPLICATION, document(), BLOB),
    ).rejects.toMatchObject({ code: 'config_written_unrecorded' });
    expect(w.only()).toMatchObject({ state: 'pending', claimedUntil: null });
    expect(w.memory.events).toEqual([]);
  });

  it('records the change another request wrote first, when GitHub refuses this one for it', async () => {
    const w = world({
      write: () => Promise.reject(configFileChanged()),
      lookup: () => Promise.resolve(PULL),
    });
    expect(await w.configs.change(context, target, APPLICATION, document(), BLOB)).toEqual(PULL);
    expect(w.only().state).toBe('completed');
  });

  it('answers a retry with the same key from its operation, reading and writing nothing again', async () => {
    const w = world();
    const first = replay();
    expect(await w.configs.change(context, target, APPLICATION, document(), BLOB, first)).toEqual(
      PULL,
    );
    expect(first.replayed).toBe(false);
    const again = replay();
    expect(await w.configs.change(context, target, APPLICATION, document(), BLOB, again)).toEqual(
      PULL,
    );
    expect(again.replayed).toBe(true);
    expect([w.reads, w.writes.length, w.memory.rows.size]).toEqual([['file'], 1, 1]);
    // The same key with another request is refused, and nothing is written.
    await expect(
      w.configs.change(context, target, APPLICATION, document(3), BLOB, replay('f'.repeat(64))),
    ).rejects.toMatchObject({ code: 'idempotency_key_reused' });
    expect(w.writes).toHaveLength(1);
  });

  it('lets an identical request at once wait for the attempt under way, and answers its result', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const w = world({ write: () => held.then(() => PULL) });
    const first = w.configs.change(context, target, APPLICATION, document(), BLOB, replay());
    // Once the first has recorded its operation and holds it.
    while (w.writes.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    const second = replay();
    const waiting = w.configs.change(context, target, APPLICATION, document(), BLOB, second);
    setTimeout(release, 30);
    expect(await Promise.all([first, waiting])).toEqual([PULL, PULL]);
    expect(second.replayed).toBe(true);
    expect(w.writes).toHaveLength(1);
    expect(w.memory.events).toHaveLength(1);
  });
});

describe('authorization checked again before GitHub is written (#600)', () => {
  it('records nothing for a request whose permission was withdrawn while GitHub was read', async () => {
    // Check 1: the request; 2: its intent, after the file was read.
    const w = world({ deny: (check) => check === 2 });
    await expect(
      w.configs.change(context, target, APPLICATION, document(), BLOB, replay()),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect([w.writes, w.memory.rows.size, w.memory.events]).toEqual([[], 0, []]);
  });

  it('abandons, unwritten, a first attempt whose permission was withdrawn after the request', async () => {
    // Checks 1 and 2: the request and its intent; 3: the attempt, just before the write.
    const w = world({ deny: (check) => check === 3 });
    await expect(
      w.configs.change(context, target, APPLICATION, document(), BLOB),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(w.writes).toEqual([]);
    expect(w.only().state).toBe('abandoned');
    expect(w.memory.events.map((event) => event.type)).toEqual(['application.config_write_failed']);
  });

  it('abandons, unwritten, a first attempt whose session ended', async () => {
    const w = world({ sessionEnded: true });
    await expect(
      w.configs.change(context, target, APPLICATION, document(), BLOB),
    ).rejects.toBeInstanceOf(AuthenticationError);
    expect(w.writes).toEqual([]);
    expect(w.only().state).toBe('abandoned');
  });

  it('writes nothing to a repository the application no longer follows', async () => {
    // Moved to another branch while its file was read: nothing is recorded.
    const early = world({ relocatedFrom: 2 });
    await expect(
      early.configs.change(context, target, APPLICATION, document(), BLOB),
    ).rejects.toMatchObject({ code: 'config_file_changed' });
    expect([early.writes, early.memory.rows.size]).toEqual([[], 0]);
    // Read for the request, then its intent; moved to another branch by its attempt.
    const w = world({ relocatedFrom: 3 });
    await expect(
      w.configs.change(context, target, APPLICATION, document(), BLOB),
    ).rejects.toMatchObject({ code: 'config_file_changed' });
    expect(w.writes).toEqual([]);
    expect(w.only().state).toBe('abandoned');
  });

  it('never abandons a later attempt refused: an earlier one may have written, so it ends unverified', async () => {
    let refusing = false;
    // The first attempt fails at GitHub; every check after it is refused.
    const w = world({
      write: () => Promise.reject(new ServiceUnavailableException('GitHub could not be reached.')),
      deny: () => refusing,
    });
    await expect(
      w.configs.change(context, target, APPLICATION, document(), BLOB),
    ).rejects.toMatchObject({ code: 'config_written_unrecorded' });
    refusing = true;
    const { id } = w.only();
    await expect(w.memory.operations.run(ORG, id)).rejects.toBeInstanceOf(NotFoundError);
    expect(w.only()).toMatchObject({ state: 'pending', attempts: 2 });
    expect(w.writes).toHaveLength(1);
    // Recovery never checks a session it does not have: the request checked it twice, before
    // writing and before answering.
    expect(w.sessions).toHaveLength(2);
    // Nor does it ask GitHub to write before it looked for the earlier write: none there.
    expect(w.lookups).toEqual([HEAD]);
    const weekLater = new Date(Date.now() + 8 * 24 * 3600 * 1000);
    expect((await w.memory.operations.run(ORG, id, () => weekLater)).state).toBe('unverified');
    expect(w.memory.events.map((event) => [event.type, event.payload])).toEqual([
      [
        'application.config_write_unverified',
        expect.objectContaining({ mode: 'pull_request', operationId: id }),
      ],
    ]);
  });
});

describe('a change sent again after the branch moved on (#214)', () => {
  it('answers the commit an earlier request wrote, and records nothing again', async () => {
    const earlier = {
      via: 'commit' as const,
      commitSha: 'e'.repeat(40),
      url: `https://github.com/acme-corp/web/commit/${'e'.repeat(40)}`,
    };
    const w = world({ moved: 'f'.repeat(40), earlier });
    expect(await w.configs.change(context, target, APPLICATION, document(), BLOB)).toEqual(earlier);
    expect(w.writes).toEqual([]);
    // The operation that wrote it records it: no second record, no operation.
    expect([w.memory.events, w.memory.rows.size]).toEqual([[], 0]);
    expect(w.lookups).toEqual([undefined]);
  });

  it('refuses a change whose file moved on by anything else', async () => {
    const w = world({ moved: 'f'.repeat(40) });
    await expect(
      w.configs.change(context, target, APPLICATION, document(), BLOB),
    ).rejects.toMatchObject({ code: 'config_file_changed' });
    expect([w.writes, w.memory.events, w.memory.rows.size]).toEqual([[], [], 0]);
  });

  it('writes nothing for a change that leaves the file as it is', async () => {
    const w = world();
    await expect(
      w.configs.change(
        context,
        target,
        APPLICATION,
        { version: 1, name: 'web', build: { type: 'dockerfile' }, run: { port: 3000 } },
        BLOB,
      ),
    ).rejects.toMatchObject({ code: 'config_unchanged' });
    expect([w.writes, w.memory.rows.size]).toEqual([[], 0]);
  });
});

// CodeRabbit on #704.
describe('a change found, waited for or repeated (#600)', () => {
  it('records the write an earlier attempt made even once who asked lost the right to write', async () => {
    let calls = 0;
    let refusing = false;
    const w = world({
      // GitHub took the change; its answer never came back.
      write: () => {
        calls++;
        return Promise.reject(new ServiceUnavailableException('GitHub could not be reached.'));
      },
      lookup: () => Promise.resolve(calls > 0 ? PULL : undefined),
      deny: () => refusing,
    });
    await expect(
      w.configs.change(context, target, APPLICATION, document(), BLOB),
    ).rejects.toMatchObject({ code: 'config_written_unrecorded' });
    refusing = true;
    // Recovery looks first, read only: found, it is recorded as who asked, and nothing is written.
    expect((await w.memory.operations.run(ORG, w.only().id)).state).toBe('completed');
    expect(w.writes).toHaveLength(1);
    expect(w.memory.events.map((event) => [event.type, event.actor.id])).toEqual([
      ['application.config_written', USER],
    ]);
  });

  it('audits once the write two requests found: the second as repeated, naming the first', async () => {
    const w = world();
    const first = await w.configs.change(context, target, APPLICATION, document(), BLOB, replay());
    // Another key, or none: GitHub answers the same pull request, written once.
    const again = await w.configs.change(context, target, APPLICATION, document(), BLOB, {
      ...replay(),
      key: 'f'.repeat(64),
    });
    expect(again).toEqual(first);
    const [written, repeated] = [...w.memory.rows.values()];
    expect(w.memory.events.map((event) => [event.type, event.payload['operationId']])).toEqual([
      ['application.config_written', written.id],
      ['application.config_write_repeated', repeated.id],
    ]);
    expect(w.memory.events[1].payload).toMatchObject({ earlierOperationId: written.id });
  });

  it('checks the caller again before answering what it waited for: a role withdrawn meanwhile gets nothing', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let withdrawn = false;
    const w = world({ write: () => held.then(() => PULL), deny: () => withdrawn });
    const first = w.configs.change(context, target, APPLICATION, document(), BLOB, replay());
    while (w.writes.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    const waiting = w.configs.change(context, target, APPLICATION, document(), BLOB, replay());
    // Its checks passed; then its role goes, while it waits.
    await new Promise((resolve) => setTimeout(resolve, 20));
    withdrawn = true;
    release();
    const answers = await Promise.allSettled([first, waiting]);
    expect(answers.map((answer) => answer.status)).toEqual(['rejected', 'rejected']);
    for (const answer of answers)
      if (answer.status === 'rejected') expect(answer.reason).toBeInstanceOf(NotFoundError);
    // The change was written and recorded all the same, once.
    expect(w.only().state).toBe('completed');
    expect(w.memory.events).toHaveLength(1);
  });

  it('answers through its operation a retry that finds the commit on GitHub while its audit is pending', async () => {
    const branch: { moved?: string } = {};
    const commit = {
      via: 'commit' as const,
      commitSha: 'e'.repeat(40),
      url: `https://github.com/acme-corp/web/commit/${'e'.repeat(40)}`,
    };
    const w = world({ auditFails: () => true, moved: () => branch.moved, earlier: commit });
    await expect(
      w.configs.change(context, target, APPLICATION, document(), BLOB, replay()),
    ).rejects.toMatchObject({ code: 'config_written_unrecorded' });
    // A retry with the key that missed the operation before it read GitHub: the branch moved on.
    branch.moved = 'f'.repeat(40);
    const keyed = w.memory.operations.keyed.bind(w.memory.operations);
    let lookups = 0;
    w.memory.operations.keyed = (...args) =>
      lookups++ === 0 ? Promise.resolve(undefined) : keyed(...args);
    const retry = replay();
    await expect(
      w.configs.change(context, target, APPLICATION, document(), BLOB, retry),
    ).rejects.toMatchObject({ code: 'config_written_unrecorded' });
    expect(retry.replayed).toBe(true);
    expect(w.memory.rows.size).toBe(1);
  });

  it('never starts an attempt after its wait, and never sleeps past it', async () => {
    let clock = 0;
    const slept: number[] = [];
    const w = world({ write: () => new Promise<WrittenConfigChange>(() => undefined) });
    const first = w.configs.change(context, target, APPLICATION, document(), BLOB, replay());
    void first.catch(() => undefined);
    while (w.writes.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    w.configs['waiting'] = {
      ms: 15_000,
      now: () => clock,
      sleep: (ms: number) => {
        slept.push(ms);
        clock += ms;
        return Promise.resolve();
      },
    };
    const run = w.memory.operations.run.bind(w.memory.operations);
    const runs: number[] = [];
    w.memory.operations.run = (...args) => {
      runs.push(clock);
      return run(...args);
    };
    await expect(
      w.configs.change(context, target, APPLICATION, document(), BLOB, replay()),
    ).rejects.toMatchObject({ code: 'config_written_unrecorded' });
    expect(slept.reduce((total, ms) => total + ms, 0)).toBe(15_000);
    expect(runs.every((at) => at < 15_000)).toBe(true);
  });

  it('says a change ended unverified is unknown, and never promises it will be recorded', async () => {
    const w = world({
      write: () => Promise.reject(new ServiceUnavailableException('GitHub could not be reached.')),
    });
    // Recorded eight days ago, its attempt fails: past seven days, it ends unverified.
    const old = new Date(Date.now() - 8 * 24 * 3600 * 1000);
    const answer = w.configs.change(context, target, APPLICATION, document(), BLOB, replay(), old);
    await expect(answer).rejects.toMatchObject({
      kind: 'conflict',
      code: 'config_write_unverified',
    });
    await expect(answer).rejects.not.toHaveProperty('message', expect.stringMatching(/will be/));
    expect(w.only().state).toBe('unverified');
  });

  it('never abandons a change whose pull request GitHub refused after its commit', async () => {
    const w = world({ write: () => Promise.reject(new ChangePartlyWritten()) });
    await expect(
      w.configs.change(context, target, APPLICATION, document(), BLOB),
    ).rejects.toMatchObject({ code: 'config_written_unrecorded' });
    expect(w.only()).toMatchObject({ state: 'pending', claimedUntil: null });
    expect(w.memory.events).toEqual([]);
  });

  // CodeRabbit on #704: GitHub deletes a ref unconditionally, so the branch stays, and is recorded.
  it('records the branch a refused commit left, holding nothing of the change, in its abandonment', async () => {
    const left = { branch: 'shipkeep/config-0123456789abcdef', branchHead: HEAD };
    const w = world({
      write: () => Promise.reject(new ConflictError('repository_refused_change', 'Refused.', left)),
    });
    await expect(
      w.configs.change(context, target, APPLICATION, document(), BLOB),
    ).rejects.toMatchObject({ code: 'repository_refused_change' });
    expect(w.only().state).toBe('abandoned');
    expect(w.memory.events[0]?.payload).toMatchObject({
      code: 'repository_refused_change',
      leftBranch: left.branch,
      leftBranchHead: HEAD,
    });
    // Details it could not have written name nothing.
    for (const details of [
      { branch: 'main', branchHead: HEAD },
      { branch: left.branch, branchHead: 'HEAD' },
      { branch: `${left.branch}\nX: 1`, branchHead: HEAD },
    ]) {
      const odd = world({
        write: () => Promise.reject(new ConflictError('repository_refused_change', 'x', details)),
      });
      await expect(
        odd.configs.change(context, target, APPLICATION, document(), BLOB),
      ).rejects.toMatchObject({ code: 'repository_refused_change' });
      expect(odd.memory.events[0]?.payload).not.toHaveProperty('leftBranch');
    }
  });

  it('looks for what this operation wrote only since it began, so a resend can open its own pull request', async () => {
    let calls = 0;
    const w = world({
      write: () => {
        calls++;
        return calls === 1
          ? Promise.reject(new ServiceUnavailableException('GitHub could not be reached.'))
          : Promise.resolve(PULL);
      },
    });
    await expect(
      w.configs.change(context, target, APPLICATION, document(), BLOB),
    ).rejects.toMatchObject({ code: 'config_written_unrecorded' });
    expect((await w.memory.operations.run(ORG, w.only().id)).state).toBe('completed');
    expect(w.sinces).toEqual([w.only().createdAt]);
  });

  it('checks the caller again before every answer, a failure included (CodeRabbit on #704)', async () => {
    const exits = {
      // GitHub refused it: abandoned.
      abandoned: () => Promise.reject(configFileChanged()),
      // GitHub unreachable: left to recovery.
      unrecorded: () =>
        Promise.reject(new ServiceUnavailableException('GitHub could not be reached.')),
    };
    for (const [name, write] of Object.entries(exits)) {
      let withdrawn = false;
      const w = world({
        write: () => {
          withdrawn = true;
          return write();
        },
        deny: () => withdrawn,
      });
      await expect(
        w.configs.change(context, target, APPLICATION, document(), BLOB),
        name,
      ).rejects.toBeInstanceOf(NotFoundError);
    }
    // Ended unverified: the same.
    let withdrawn = false;
    const w = world({
      write: () => {
        withdrawn = true;
        return Promise.reject(new ServiceUnavailableException('GitHub could not be reached.'));
      },
      deny: () => withdrawn,
    });
    const old = new Date(Date.now() - 8 * 24 * 3600 * 1000);
    await expect(
      w.configs.change(context, target, APPLICATION, document(), BLOB, replay(), old),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(w.only().state).toBe('unverified');
    // Its wait over, another attempt still under way: the same.
    let gone = false;
    const held = world({
      write: () => new Promise<WrittenConfigChange>(() => undefined),
      deny: () => gone,
    });
    void held.configs
      .change(context, target, APPLICATION, document(), BLOB, replay())
      .catch(() => undefined);
    while (held.writes.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    let clock = 0;
    held.configs['waiting'] = {
      ms: 1000,
      now: () => clock,
      sleep: (ms: number) => {
        gone = true;
        clock += ms;
        return Promise.resolve();
      },
    };
    await expect(
      held.configs.change(context, target, APPLICATION, document(), BLOB, replay()),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
