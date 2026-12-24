import { describe, expect, it } from 'vitest';

import { memoryOperations } from '../../../testing/memory-operations';
import type { RegistryStorage } from '../../registries/application/ports';
import { CLAIM_MS, UNVERIFIED_AFTER_MS } from '../../operations/domain/external-operation';

import { ImageRetention } from './image-retention';
import type { DeploymentTransaction, RetentionStore } from './ports';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const APP = '0190f5a8-7b1c-7e2d-8f3a-0000000000ab';
const GONE = '0190f5a8-7b1c-7e2d-8f3a-0000000000ac';
const FAILING = '0190f5a8-7b1c-7e2d-8f3a-0000000000ad';
const PROJECT = '0190f5a8-7b1c-7e2d-8f3a-0000000000ae';
const ENVIRONMENT = '0190f5a8-7b1c-7e2d-8f3a-0000000000af';
const at = (minute: number) => new Date(Date.UTC(2026, 10, 27, 12, minute));
const image = (tag: number) => `cp.example.com/${ORG}/${APP}:${String(tag)}`;

function world(
  options: {
    catalogPage?: number;
    failingTag?: string;
    /** A tag whose deletion answers with an error although the registry deleted it. */
    silentTag?: string;
    failingAudit?: boolean;
    /** How long reading the catalog's first page takes, and each deletion, on `clock`. */
    catalogMinutes?: number;
    deletionMinutes?: number;
    /** How long making a deletion's token takes, on `clock`, before the fence is checked. */
    tokenMinutes?: number;
    /**
     * A tag whose first deletion the registry receives but carries out only when the test says,
     * its client giving up meanwhile; another deletion of it is refused until then.
     */
    lateTag?: string;
  } = {},
) {
  let late: { carryOut: () => void; giveUp: () => void } | undefined;
  let carried = false;
  let received: () => void = () => undefined;
  const receivedLate = new Promise<void>((resolve) => (received = resolve));
  let time = at(30);
  const clock = () => time;
  const wait = (minutes = 0) => {
    time = new Date(time.getTime() + minutes * 60_000);
  };
  let auditDown = options.failingAudit ?? false;
  let registryDown = false;
  const repositories = [
    `${ORG}/${APP}`,
    `${ORG}/${GONE}`,
    `${ORG}/${FAILING}`,
    'library/nginx',
    `${ORG}/not-an-id`,
  ];
  const tags = new Map<string, string[]>([
    // Release 9's build failed after it pushed; `latest` is a tag no release runs.
    [`${ORG}/${APP}`, ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'latest']],
    [`${ORG}/${GONE}`, ['1']],
    [`${ORG}/${FAILING}`, ['1']],
    ['library/nginx', ['1']],
  ]);
  const deleted: string[] = [];
  /** The deletions made under an operation's claim. */
  const fenced: string[] = [];
  const catalogCalls: (string | undefined)[] = [];
  const registry: RegistryStorage = {
    // Pages shorter than asked for, as a registry may answer before the end.
    repositories: (last, limit) => {
      if (last === undefined) wait(options.catalogMinutes);
      catalogCalls.push(last);
      const from = last === undefined ? 0 : repositories.indexOf(last) + 1;
      return Promise.resolve(
        repositories.slice(from, from + Math.min(limit, options.catalogPage ?? limit)),
      );
    },
    tags: (repository) => {
      if (repository.endsWith(FAILING) || registryDown)
        return Promise.reject(new Error('internal detail'));
      return Promise.resolve([...(tags.get(repository) ?? [])]);
    },
    deleteTag: (repository, tag, fence) => {
      if (fence) fenced.push(`${repository}:${tag}`);
      // As the registry client does: the token first, then the fence, then the request.
      wait(options.tokenMinutes);
      if (fence && !fence.inTime()) return Promise.reject(new Error('lapsed'));
      wait(options.deletionMinutes);
      if (tag === options.failingTag) return Promise.reject(new Error('internal detail'));
      if (tag === options.lateTag && !carried) {
        if (late) return Promise.reject(new Error('internal detail'));
        return new Promise<boolean>((_, reject) => {
          late = {
            carryOut: () => {
              carried = true;
              tags.set(
                repository,
                (tags.get(repository) ?? []).filter((other) => other !== tag),
              );
              deleted.push(`${repository}:${tag}`);
            },
            giveUp: () => {
              reject(new Error('timed out'));
            },
          };
          received();
        });
      }
      const held = tags.get(repository) ?? [];
      if (!held.includes(tag)) return Promise.resolve(false);
      tags.set(
        repository,
        held.filter((other) => other !== tag),
      );
      deleted.push(`${repository}:${tag}`);
      if (tag === options.silentTag) return Promise.reject(new Error('internal detail'));
      return Promise.resolve(true);
    },
    // Retention never reads a manifest: it deletes tags only.
    manifest: () => Promise.reject(new Error('retention read a manifest')),
    keepTag: () => Promise.reject(new Error('retention wrote a tag')),
  };
  /** Releases deployed since the run read them: a rollback that now needs tag 3. */
  let rolledBackTo3 = false;
  const store: RetentionStore = {
    releases: (applicationId) =>
      Promise.resolve(
        applicationId === APP
          ? {
              projectId: PROJECT,
              environmentId: ENVIRONMENT,
              releases: [
                ...Array.from({ length: 8 }, (_, index) => ({
                  number: index + 1,
                  image: image(index + 1),
                  deployments: [{ state: 'succeeded', finishedAt: at(index) }],
                })),
                {
                  number: 9,
                  image: image(9),
                  deployments: [{ state: 'failed', finishedAt: at(20) }],
                },
                // A rollback to release 2 made release 10, which runs release 2's image.
                {
                  number: 10,
                  image: image(2),
                  deployments: [{ state: 'succeeded', finishedAt: at(25) }],
                },
                ...(rolledBackTo3
                  ? [
                      {
                        number: 11,
                        image: image(3),
                        deployments: [{ state: 'running', finishedAt: null }],
                      },
                    ]
                  : []),
              ],
            }
          : undefined,
      ),
  };
  const tenants: string[] = [];
  const transaction: DeploymentTransaction = {
    runTenant: (organizationId, work) => {
      tenants.push(organizationId);
      return work();
    },
  };
  const memory = memoryOperations({ failingAudit: () => auditDown });
  const retention = new ImageRetention(registry, store, transaction, memory.operations);
  retention.onModuleInit();
  return {
    retention,
    clock,
    operations: memory.operations,
    rows: memory.rows,
    scheduled: memory.scheduled,
    deleted,
    fenced,
    events: memory.events,
    tenants,
    catalogCalls,
    tags,
    auditUp: () => {
      auditDown = false;
    },
    registry: (up: boolean) => {
      registryDown = !up;
    },
    rollBackTo3: () => {
      rolledBackTo3 = true;
    },
    /** The late deletion: once received, carried out by the registry, given up by its client. */
    late: {
      received: receivedLate,
      carryOut: () => late?.carryOut(),
      giveUp: () => late?.giveUp(),
    },
  };
}

describe('image retention runs (ADR 0030)', () => {
  it('removes the tags no kept release runs, keeps the one a rollback runs, and audits it', async () => {
    const { retention, deleted, events } = world();
    const result = await retention.run(() => at(30));
    // Releases 10 (release 2's image) and 4 to 8 are the six last deployed with success; release
    // 9 failed, release 3 is the seventh, and no release runs tag 10 or `latest`.
    expect(deleted.filter((entry) => entry.startsWith(`${ORG}/${APP}:`)).sort()).toEqual(
      ['1', '10', '3', '9', 'latest'].map((tag) => `${ORG}/${APP}:${tag}`),
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'application.images_pruned',
      organizationId: ORG,
      target: { type: 'application', id: APP },
      payload: { applicationId: APP, tags: '1,10,3,9,latest', count: 5 },
    });
    expect(result).toEqual({ repositories: 5, deleted: 6 });
  });

  it('empties the repository of an application that no longer exists, without an audit event', async () => {
    const { retention, deleted, events } = world();
    await retention.run(() => at(30));
    expect(deleted).toContain(`${ORG}/${GONE}:1`);
    expect(events.every((event) => event.target.id !== GONE)).toBe(true);
  });

  it("leaves the registry's other repositories alone, and goes on after one that fails", async () => {
    const { retention, deleted, tenants } = world();
    await retention.run(() => at(30));
    expect(
      deleted.some((entry) => entry.startsWith('library/') || entry.includes('not-an-id')),
    ).toBe(false);
    expect(deleted.some((entry) => entry.includes(FAILING))).toBe(false);
    // Each application's releases are read in its own organization's tenant scope.
    expect(new Set(tenants)).toEqual(new Set([ORG]));
  });

  it('goes on after a tag it cannot remove, and audits the others', async () => {
    const { retention, deleted, events } = world({ failingTag: '3' });
    await retention.run(() => at(30));
    expect(deleted).not.toContain(`${ORG}/${APP}:3`);
    expect(deleted).toContain(`${ORG}/${APP}:9`);
    // Read again, the registry still holds it: a failure it can prove, not a deletion.
    expect(events[0]?.payload).toMatchObject({ tags: '1,10,9,latest', count: 4, failed: '3' });
  });

  it('removes the tags even when the audit cannot be written, counts them, and goes on', async () => {
    const { retention, deleted, rows } = world({ failingAudit: true });
    const result = await retention.run(() => at(30));
    expect(deleted).toContain(`${ORG}/${APP}:1`);
    expect(deleted).toContain(`${ORG}/${GONE}:1`);
    expect(result.repositories).toBe(5);
    // Five of the application, one of the deleted one; the operation waits for its audit.
    expect(result.deleted).toBe(6);
    expect([...rows.values()].map((row) => row.state)).toEqual(['applied']);
  });

  it('reads the catalog past short pages, to the empty one', async () => {
    const { retention, deleted, catalogCalls } = world({ catalogPage: 2 });
    const result = await retention.run(() => at(30));
    expect(result.repositories).toBe(5);
    expect(deleted).toContain(`${ORG}/${GONE}:1`);
    expect(catalogCalls).toEqual([
      undefined,
      `${ORG}/${GONE}`,
      'library/nginx',
      `${ORG}/not-an-id`,
    ]);
  });

  it('records the deletion before it, as an operation whose recovery is queued with it (ADR 0036)', async () => {
    const { retention, rows, scheduled } = world();
    await retention.run(() => at(30));
    const operation = [...rows.values()].at(0);
    expect(operation).toMatchObject({
      organizationId: ORG,
      kind: 'registry_tag_deletion',
      applicationId: APP,
      state: 'completed',
      intent: { repository: `${ORG}/${APP}`, candidates: ['1', '10', '3', '9', 'latest'] },
      result: { deleted: ['1', '10', '3', '9', 'latest'], kept: [], absent: [], failed: [] },
    });
    expect(scheduled).toEqual([operation?.id]);
  });

  it('keeps the deletion when the audit fails, and audits it once on recovery', async () => {
    const w = world({ failingAudit: true });
    await w.retention.run(() => at(30));
    const operation = [...w.rows.values()].at(0);
    expect(operation?.state).toBe('applied');
    expect(w.events).toHaveLength(0);
    w.auditUp();
    if (!operation) throw new Error('no operation');
    await w.operations.run(ORG, operation.id, () => at(40));
    await w.operations.run(ORG, operation.id, () => at(41));
    expect(w.rows.get(operation.id)?.state).toBe('completed');
    expect(w.events).toHaveLength(1);
    expect(w.events[0]?.payload).toMatchObject({ tags: '1,10,3,9,latest', count: 5 });
  });

  it('reports as absent, never as deleted, the tags an attempt that crashed had deleted', async () => {
    const w = world();
    // The intent is recorded, then the process stops: the registry deletes but nothing is kept.
    const id = await w.operations.begin(
      {
        organizationId: ORG,
        kind: 'registry_tag_deletion',
        applicationId: APP,
        intent: {
          repository: `${ORG}/${APP}`,
          candidates: ['1', '9'],
          projectId: ORG,
          environmentId: ORG,
        },
      },
      at(30),
    );
    w.tags.set(
      `${ORG}/${APP}`,
      (w.tags.get(`${ORG}/${APP}`) ?? []).filter((tag) => tag !== '1'),
    );
    await w.operations.run(ORG, id, () => at(31));
    expect(w.rows.get(id)?.result).toEqual({ deleted: ['9'], kept: [], absent: ['1'], failed: [] });
    expect(w.events[0]?.payload).toMatchObject({ tags: '9', count: 1, absent: '1' });
  });

  it('calls absent, not failed, a tag whose deletion answered with an error yet happened', async () => {
    const { retention, events } = world({ silentTag: '3' });
    await retention.run(() => at(30));
    expect(events[0]?.payload).toMatchObject({ tags: '1,10,9,latest', count: 4, absent: '3' });
    expect(events[0]?.payload).not.toHaveProperty('failed');
  });

  it('keeps a tag that a deployment needs since the intent was recorded', async () => {
    const w = world();
    const id = await w.operations.begin(
      {
        organizationId: ORG,
        kind: 'registry_tag_deletion',
        applicationId: APP,
        intent: {
          repository: `${ORG}/${APP}`,
          candidates: ['1', '3'],
          projectId: ORG,
          environmentId: ORG,
        },
      },
      at(30),
    );
    w.rollBackTo3();
    await w.operations.run(ORG, id, () => at(31));
    expect(w.rows.get(id)?.result).toEqual({ deleted: ['1'], kept: ['3'], absent: [], failed: [] });
    expect(w.deleted).not.toContain(`${ORG}/${APP}:3`);
  });

  it('audits under its application an operation whose application was deleted meanwhile (CodeRabbit on #690)', async () => {
    const w = world();
    const begin = (candidates: string[]) =>
      w.operations.begin(
        {
          organizationId: ORG,
          kind: 'registry_tag_deletion',
          applicationId: APP,
          intent: {
            repository: `${ORG}/${APP}`,
            candidates,
            projectId: PROJECT,
            environmentId: ENVIRONMENT,
          },
        },
        at(30),
      );
    const completed = await begin(['1']);
    const unverified = await begin(['9']);
    // The application is deleted: its operations stay, with no application.
    for (const id of [completed, unverified]) {
      const row = w.rows.get(id);
      if (row) w.rows.set(id, { ...row, applicationId: null });
    }
    await w.operations.run(ORG, completed, () => at(31));
    w.registry(false);
    await w.operations.run(ORG, unverified, () => new Date(at(30).getTime() + UNVERIFIED_AFTER_MS));
    expect(w.rows.get(completed)?.state).toBe('completed');
    expect(w.rows.get(unverified)?.state).toBe('unverified');
    expect(
      w.events.map((event) => [event.type, event.target, event.payload['applicationId']]),
    ).toEqual([
      ['application.images_pruned', { type: 'application', id: APP }, APP],
      ['application.images_prune_unverified', { type: 'application', id: APP }, APP],
    ]);
  });

  it('claims an operation when the pass reaches its repository, not when the pass began (CodeRabbit on #690)', async () => {
    const w = world({ catalogMinutes: 40 });
    await w.retention.run(w.clock);
    const operation = [...w.rows.values()].at(0);
    expect(operation?.createdAt).toEqual(at(70));
    expect(operation?.claimedUntil).toEqual(new Date(at(70).getTime() + CLAIM_MS));
  });

  it("deletes an application's tags under the operation's claim, those of a deleted one without (CodeRabbit on #690)", async () => {
    const w = world();
    await w.retention.run(w.clock);
    expect(w.fenced.sort()).toEqual(
      ['1', '10', '3', '9', 'latest'].map((tag) => `${ORG}/${APP}:${tag}`),
    );
    expect(w.deleted).toContain(`${ORG}/${GONE}:1`);
  });

  it('records nothing for a deletion its fence stopped, even the last one (CodeRabbit on #690)', async () => {
    // The token takes 29 minutes: the deletion is never sent.
    const w = world({ tokenMinutes: 29 });
    const id = await w.operations.begin(
      {
        organizationId: ORG,
        kind: 'registry_tag_deletion',
        applicationId: APP,
        intent: {
          repository: `${ORG}/${APP}`,
          candidates: ['9'],
          projectId: PROJECT,
          environmentId: ENVIRONMENT,
        },
      },
      at(30),
    );
    await expect(w.operations.run(ORG, id, w.clock)).rejects.toThrow();
    expect(w.rows.get(id)?.state).toBe('pending');
    expect(w.deleted).toEqual([]);
    expect(w.events).toHaveLength(0);
  });

  it('stops deleting before its claim lapses, and leaves the rest to the attempt that takes over (CodeRabbit on #690)', async () => {
    // Each deletion takes 10 minutes: the claim, taken at minute 30, lapses at minute 60.
    const w = world({ deletionMinutes: 10 });
    await w.retention.run(w.clock);
    const operation = [...w.rows.values()].at(0);
    if (!operation) throw new Error('no operation');
    expect(operation.state).toBe('pending');
    // Started at minutes 30, 40 and 50; none from minute 59 on.
    expect(w.deleted.filter((entry) => entry.startsWith(`${ORG}/${APP}:`))).toEqual(
      ['1', '10', '3'].map((tag) => `${ORG}/${APP}:${tag}`),
    );
    expect(w.events).toHaveLength(0);
    await w.operations.run(ORG, operation.id, () => at(61));
    expect(w.rows.get(operation.id)?.result).toEqual({
      deleted: ['9', 'latest'],
      kept: [],
      absent: ['1', '10', '3'],
      failed: [],
    });
    expect(w.events.map((event) => event.payload)).toMatchObject([
      { tags: '9,latest', count: 2, absent: '1,10,3' },
    ]);
  });

  it('stays pending while the registry cannot be read, then ends unverified after 7 days', async () => {
    const w = world();
    const id = await w.operations.begin(
      {
        organizationId: ORG,
        kind: 'registry_tag_deletion',
        applicationId: APP,
        intent: {
          repository: `${ORG}/${APP}`,
          candidates: ['1'],
          projectId: ORG,
          environmentId: ORG,
        },
      },
      at(30),
    );
    w.registry(false);
    await expect(w.operations.run(ORG, id, () => at(31))).rejects.toThrow();
    expect(w.rows.get(id)?.state).toBe('pending');
    expect(w.events).toHaveLength(0);
    const later = new Date(at(30).getTime() + UNVERIFIED_AFTER_MS);
    await w.operations.run(ORG, id, () => later);
    expect(w.rows.get(id)?.state).toBe('unverified');
    expect(w.events).toHaveLength(1);
    expect(w.events[0]).toMatchObject({
      type: 'application.images_prune_unverified',
      payload: { candidates: '1', operationId: id },
    });
  });
});

/**
 * NOT A GUARANTEE: the known limit ADR 0036 documents. No client can fence a deletion the registry
 * received and carries out after the client gave up on it. When that happens after another attempt
 * took over, the record that attempt made is wrong, and nothing corrects it. These tests pin down
 * that outcome so a change to it is seen; they do not describe a behaviour to rely on.
 */
describe('residual risk (ADR 0036): a deletion the registry carries out after takeover', () => {
  const lateRun = async (tag: string, beforeTakeover: (w: ReturnType<typeof world>) => void) => {
    const w = world({ lateTag: tag });
    const id = await w.operations.begin(
      {
        organizationId: ORG,
        kind: 'registry_tag_deletion',
        applicationId: APP,
        intent: {
          repository: `${ORG}/${APP}`,
          candidates: [tag],
          projectId: PROJECT,
          environmentId: ENVIRONMENT,
        },
      },
      at(30),
    );
    // The first attempt sends its deletion in time; the registry receives it and holds it.
    const lost = w.operations.run(ORG, id, () => at(30));
    await w.late.received;
    beforeTakeover(w);
    // Its claim lapses; another attempt takes over and records what it sees.
    expect((await w.operations.run(ORG, id, () => at(61))).state).toBe('completed');
    const recorded = w.rows.get(id)?.result;
    // Only then does the registry carry out the first deletion; that client gave up long ago.
    w.late.carryOut();
    w.late.giveUp();
    expect((await lost).state).toBe('completed');
    return { w, id, recorded };
  };

  /** Nothing corrects it: the next daily run and a sweep leave the record as it is. */
  const uncorrected = async (w: ReturnType<typeof world>, id: string, tag: string) => {
    const before = structuredClone(w.rows.get(id)?.result);
    await w.retention.run(() => at(24 * 60));
    expect(await w.operations.sweep(ORG, () => at(48 * 60))).toEqual({ taken: 0, left: 0 });
    expect(w.rows.get(id)?.result).toEqual(before);
    // The next run proposed no deletion of the tag: the registry no longer lists it.
    expect(
      [...w.rows.values()].filter(
        (row) => row.id !== id && (row.intent as { candidates: string[] }).candidates.includes(tag),
      ),
    ).toEqual([]);
  };

  it('leaves the tag recorded failed while it is gone, and nothing corrects that', async () => {
    const { w, id, recorded } = await lateRun('9', () => undefined);
    // The attempt that took over saw its own deletion refused and the tag still there.
    expect(recorded).toEqual({ deleted: [], kept: [], absent: [], failed: ['9'] });
    expect(w.tags.get(`${ORG}/${APP}`)).not.toContain('9');
    expect(w.events.map((event) => event.payload['failed'])).toEqual(['9']);
    await uncorrected(w, id, '9');
  });

  it('leaves the tag recorded kept while it is gone, and nothing corrects that', async () => {
    // A deployment comes to need tag 3 between the two attempts.
    const { w, id, recorded } = await lateRun('3', (current) => {
      current.rollBackTo3();
    });
    expect(recorded).toEqual({ deleted: [], kept: ['3'], absent: [], failed: [] });
    expect(w.tags.get(`${ORG}/${APP}`)).not.toContain('3');
    await uncorrected(w, id, '3');
  });
});
