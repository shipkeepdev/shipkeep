import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

import { createEvent, type DomainEvent, SYSTEM_ACTOR } from '@shipkeep/domain';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { DomainEventBus } from '../../platform/events/domain-event-bus';
import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { auditLog } from '../../testing/audit-log';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { ImageRetention } from '../deployments/application/image-retention';

import { ExternalOperations } from './application/external-operations';
import {
  EXTERNAL_OPERATION_STORE,
  type ExternalOperationStore,
  OPERATION_RECOVERY,
  type OperationHandler,
  type OperationRecovery,
} from './application/ports';
import { UNVERIFIED_AFTER_MS } from './domain/external-operation';
import { ExternalOperationsWorker } from './infrastructure/operation-recovery';

/** What the registry below answers: a body no parser reads, which its error quotes. */
const MARKER = 'skfake42';

const intent = (organizationId: string) => ({
  repository: `${organizationId}/0190f5a8-7b1c-7e2d-8f3a-0000000000ab`,
  candidates: ['1', '2'],
  projectId: organizationId,
  environmentId: organizationId,
});

/** ADR 0036: external operations in PostgreSQL, under row security. */
describe('external operations with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  // What setup opened, closed even when a later step failed (CodeRabbit on #690).
  let opened: typeof fixture | undefined;
  let connected: Client | undefined;
  let admin: Client;
  const store = () => fixture.app.get<ExternalOperationStore>(EXTERNAL_OPERATION_STORE);
  const tenant = <T>(organizationId: string, work: () => Promise<T>) =>
    fixture.app.get(PrismaUnitOfWork).runTenant(organizationId, work);
  const sql = async (text: string, values: readonly unknown[] = []) =>
    (await admin.query<Record<string, unknown>>(text, [...values])).rows;
  const jobs = async (operationId: string) =>
    Number(
      (
        await sql(
          "SELECT count(*)::int AS n FROM shipkeep_jobs.job WHERE name = 'external-operations' AND data->>'operationId' = $1",
          [operationId],
        )
      ).at(0)?.['n'],
    );

  // A registry that answers every request with a malformed body (CodeRabbit on #690).
  const asked: string[] = [];
  let registry: Server | undefined;
  const registryUrl = process.env['REGISTRY_URL'];

  beforeAll(async () => {
    registry = createServer((request, response) => {
      asked.push(`${request.method ?? ''} ${request.url ?? ''}`);
      response.writeHead(200, { 'content-type': 'application/json' }).end(MARKER);
    });
    await new Promise<void>((resolve) => registry?.listen(0, '127.0.0.1', resolve));
    const { port } = registry.address() as AddressInfo;
    process.env['REGISTRY_URL'] = `http://127.0.0.1:${String(port)}`;
    opened = await tenantHttpFixture();
    fixture = opened;
    admin = new Client({ connectionString: fixture.databaseUrl });
    connected = admin;
    await admin.connect();
  });
  // Each step runs whatever failed before it; the first failure is reported.
  afterAll(async () => {
    const failures: unknown[] = [];
    for (const close of [
      () => connected?.end(),
      () => opened?.close(),
      () =>
        new Promise<void>((resolve, reject) => {
          if (!registry?.listening) {
            resolve();
            return;
          }
          registry.close((error) => {
            if (error) reject(error);
            else resolve();
          });
        }),
      () => {
        if (registryUrl === undefined) Reflect.deleteProperty(process.env, 'REGISTRY_URL');
        else process.env['REGISTRY_URL'] = registryUrl;
        return Promise.resolve();
      },
    ]) {
      try {
        await close();
      } catch (error: unknown) {
        failures.push(error);
      }
    }
    if (failures.length) throw failures[0];
  });

  it('records an operation with its recovery job in one transaction, or neither', async () => {
    const operations = fixture.app.get(ExternalOperations);
    const id = await operations.begin({
      organizationId: fixture.organizationId,
      kind: 'registry_tag_deletion',
      applicationId: null,
      intent: intent(fixture.organizationId),
    });
    expect(await jobs(id)).toBe(1);
    // A transaction that fails after begin() keeps neither the operation nor its job.
    let rolledBack: string | undefined;
    await expect(
      tenant(fixture.organizationId, async () => {
        rolledBack = await operations.begin({
          organizationId: fixture.organizationId,
          kind: 'registry_tag_deletion',
          applicationId: null,
          intent: intent(fixture.organizationId),
        });
        throw new Error('the command failed');
      }),
    ).rejects.toThrow(); // runTenant hides the cause behind a fixed message
    if (!rolledBack) throw new Error('begin did not run');
    expect(await jobs(rolledBack)).toBe(0);
    expect(await sql('SELECT 1 FROM external_operations WHERE id = $1', [rolledBack])).toEqual([]);
  });

  it('keeps a sweep schedule per organization, committed with its first operation (CodeRabbit on #690)', async () => {
    const operations = fixture.app.get(ExternalOperations);
    const schedules = async (organizationId: string) =>
      sql(
        "SELECT cron, data FROM shipkeep_jobs.schedule WHERE name = 'external-operations-sweep' AND key = $1",
        [organizationId],
      );
    // A transaction that fails leaves no schedule behind.
    const foreign = fixture.foreignId;
    expect(await schedules(foreign)).toEqual([]);
    await expect(
      tenant(foreign, async () => {
        await operations.begin({
          organizationId: foreign,
          kind: 'registry_tag_deletion',
          applicationId: null,
          intent: intent(foreign),
        });
        throw new Error('the command failed');
      }),
    ).rejects.toThrow();
    expect(await schedules(foreign)).toEqual([]);
    // One that commits keeps one, whatever number of operations it records.
    for (let i = 0; i < 2; i++)
      await operations.begin({
        organizationId: foreign,
        kind: 'registry_tag_deletion',
        applicationId: null,
        intent: intent(foreign),
      });
    expect(await schedules(foreign)).toEqual([
      { cron: '*/15 * * * *', data: { organizationId: foreign } },
    ]);
  });

  it('lists the operations a sweep takes up: not ended, untouched for a while, its own only', async () => {
    const org = fixture.organizationId;
    const now = new Date();
    const hourAgo = new Date(now.getTime() - 3600_000);
    const add = async (at: Date) => {
      const id = uuidv7();
      await tenant(org, () =>
        store().insert({
          id,
          organizationId: org,
          kind: 'registry_tag_deletion',
          applicationId: null,
          intent: intent(org),
          now: at,
        }),
      );
      return id;
    };
    const stale = await add(hourAgo);
    const fresh = await add(now);
    const ended = await add(hourAgo);
    await tenant(org, () => store().end(org, ended, 'abandoned', hourAgo));
    const halfHourAgo = new Date(now.getTime() - 1800_000);
    const listed = await tenant(org, () => store().unfinished(org, halfHourAgo, 500));
    expect(listed).toContain(stale);
    expect(listed).not.toContain(fresh);
    expect(listed).not.toContain(ended);
    expect(
      await tenant(fixture.foreignId, () => store().unfinished(org, halfHourAgo, 500)),
    ).toEqual([]);
    // Touched, as a sweep does before it runs one, it goes behind the others (CodeRabbit on #690).
    await tenant(org, () => store().touch(org, stale, now));
    expect(await tenant(org, () => store().unfinished(org, halfHourAgo, 500))).not.toContain(stale);
    // An ended operation stays as it ended.
    await tenant(org, () => store().touch(org, ended, now));
    expect(await tenant(org, () => store().find(org, ended))).toMatchObject({ state: 'abandoned' });
  });

  it('ties an operation to an application of its own organization, and keeps it once the application is deleted (CodeRabbit on #690)', async () => {
    const org = fixture.organizationId;
    const application = uuidv7();
    await sql(
      `INSERT INTO applications (id, organization_id, project_id, environment_id, name, source, config, config_sha, created_at, updated_at)
       SELECT $1::uuid, organization_id, project_id, id, $3, 'image', '{}', repeat('0', 64), now(), now()
       FROM environments WHERE id = $2`,
      [application, fixture.environmentId, `ops-${application.slice(-8)}`],
    );
    const add = (organizationId: string) =>
      sql(
        `INSERT INTO external_operations (id, organization_id, kind, application_id, intent, created_at, updated_at)
         VALUES ($1, $2, 'registry_tag_deletion', $3, '{}', now(), now()) RETURNING id`,
        [uuidv7(), organizationId, application],
      );
    // Another organization's operation cannot name it.
    await expect(add(fixture.foreignId)).rejects.toThrow(/external_operations_application_fkey/);
    const id = (await add(org)).at(0)?.['id'];
    await sql('DELETE FROM applications WHERE id = $1', [application]);
    expect(
      await sql('SELECT application_id, organization_id FROM external_operations WHERE id = $1', [
        id,
      ]),
    ).toEqual([{ application_id: null, organization_id: org }]);
  });

  it('audits under its application an operation finished after the application was deleted (CodeRabbit on #690)', async () => {
    const org = fixture.organizationId;
    const application = uuidv7();
    await sql(
      `INSERT INTO applications (id, organization_id, project_id, environment_id, name, source, config, config_sha, created_at, updated_at)
       SELECT $1::uuid, organization_id, project_id, id, $3, 'image', '{}', repeat('0', 64), now(), now()
       FROM environments WHERE id = $2`,
      [application, fixture.environmentId, `gone-${application.slice(-8)}`],
    );
    const operations = fixture.app.get(ExternalOperations);
    const begin = (now?: Date) =>
      operations.begin(
        {
          organizationId: org,
          kind: 'registry_tag_deletion',
          applicationId: application,
          intent: { ...intent(org), repository: `${org}/${application}` },
        },
        now,
      );
    const completed = await begin();
    // Recorded eight days ago: its registry stays unreadable, so it ends unverified.
    const unverified = await begin(new Date(Date.now() - UNVERIFIED_AFTER_MS - 86_400_000));
    await sql('DELETE FROM applications WHERE id = $1', [application]);
    // The app's own audit of tag deletions; the registry's answer is stubbed.
    const retention = fixture.app.get(ImageRetention);
    const handler = (apply: OperationHandler['apply']): OperationHandler => ({
      intent: (value) => retention.intent(value),
      result: (value) => retention.result(value),
      apply,
      completed: (operation, result, now) =>
        retention.completed(operation as never, result as never, now),
      unverified: (operation, now) => retention.unverified(operation as never, now),
    });
    const answered = handler(() =>
      Promise.resolve({ deleted: ['1'], kept: [], absent: ['2'], failed: [] }),
    );
    const unreadable = handler(() => Promise.reject(new Error('registry down')));
    expect((await operations.run(org, completed, undefined, answered)).state).toBe('completed');
    expect((await operations.run(org, unverified, undefined, unreadable)).state).toBe('unverified');
    const events = await auditLog().findMany({ where: { targetId: application } });
    expect(
      events
        .map((event) => [event.action, event.targetType, event.organizationId])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]), 'en')),
    ).toEqual([
      ['application.images_prune_unverified', 'application', org],
      ['application.images_pruned', 'application', org],
    ]);
    expect(
      await sql(
        'SELECT application_id, state FROM external_operations WHERE id = ANY($1::uuid[])',
        [[completed, unverified]],
      ),
    ).toEqual(
      expect.arrayContaining([
        { application_id: null, state: 'completed' },
        { application_id: null, state: 'unverified' },
      ]),
    );
  });

  it('moves an operation only from the state each step expects', async () => {
    const id = uuidv7();
    const org = fixture.organizationId;
    const now = new Date();
    const result = { deleted: ['1'], kept: [], absent: ['2'], failed: [] };
    await tenant(org, () =>
      store().insert({
        id,
        organizationId: org,
        kind: 'registry_tag_deletion',
        applicationId: null,
        intent: intent(org),
        now,
      }),
    );
    // Not applied yet: it cannot complete.
    expect(await tenant(org, () => store().end(org, id, 'completed', now))).toBe(false);
    // One attempt holds it at a time; another may take over once the claim lapsed, and the
    // first attempt can then record nothing (CodeRabbit on #690).
    const claim = new Date(now.getTime() + 60_000);
    expect(await tenant(org, () => store().claim(org, id, now, claim))).toBe(true);
    expect(await tenant(org, () => store().claim(org, id, now, new Date(now.getTime() + 1)))).toBe(
      false,
    );
    const lapsed = new Date(claim.getTime() + 1);
    const taken = new Date(lapsed.getTime() + 60_000);
    expect(await tenant(org, () => store().claim(org, id, lapsed, taken))).toBe(true);
    // A lost attempt cannot let go of the claim another holds now (#600).
    await tenant(org, () => store().release(org, id, claim));
    expect(await tenant(org, () => store().claim(org, id, lapsed, claim))).toBe(false);
    expect(await tenant(org, () => store().applied(org, id, result, now, claim))).toBe(false);
    expect(await tenant(org, () => store().end(org, id, 'unverified', now, claim))).toBe(false);
    // The attempt holding it lets go: the next takes it up at once, before the claim lapses.
    await tenant(org, () => store().release(org, id, taken));
    expect(await tenant(org, () => store().claim(org, id, lapsed, taken))).toBe(true);
    expect(await tenant(org, () => store().applied(org, id, result, now, taken))).toBe(true);
    // Applied, it keeps its claim: only a pending operation is let go.
    await tenant(org, () => store().release(org, id, taken));
    expect(
      (await sql('SELECT claimed_until FROM external_operations WHERE id = $1', [id]))[0]?.[
        'claimed_until'
      ],
    ).toEqual(taken);
    // Applied, it holds its result: it can only complete, never end unverified (CodeRabbit on #690).
    expect(await tenant(org, () => store().end(org, id, 'unverified', now))).toBe(false);
    // A second attempt never records over the first.
    expect(
      await tenant(org, () => store().applied(org, id, { ...result, deleted: [] }, now, taken)),
    ).toBe(false);
    expect(await tenant(org, () => store().end(org, id, 'abandoned', now))).toBe(false);
    expect(await tenant(org, () => store().end(org, id, 'completed', now))).toBe(true);
    expect(await tenant(org, () => store().end(org, id, 'completed', now))).toBe(false);
    expect(await tenant(org, () => store().end(org, id, 'unverified', now))).toBe(false);
    const stored = await tenant(org, () => store().find(org, id));
    expect(stored).toMatchObject({ state: 'completed', result });
    // Kept 30 days after it ended, then deleted.
    await tenant(org, () => store().prune(org, now));
    expect(await tenant(org, () => store().find(org, id))).toBeDefined();
    await tenant(org, () => store().prune(org, new Date(now.getTime() + 1)));
    expect(await tenant(org, () => store().find(org, id))).toBeUndefined();
  });

  it("keeps each organization's operations to itself", async () => {
    const id = uuidv7();
    const org = fixture.organizationId;
    await tenant(org, () =>
      store().insert({
        id,
        organizationId: org,
        kind: 'registry_tag_deletion',
        applicationId: null,
        intent: intent(org),
        now: new Date(),
      }),
    );
    const foreign = fixture.foreignId;
    expect(await tenant(foreign, () => store().find(org, id))).toBeUndefined();
    expect(await tenant(foreign, () => store().claim(org, id, new Date(), new Date()))).toBe(false);
    // Nor can one organization write an operation for another.
    await expect(
      tenant(foreign, () =>
        store().insert({
          id: uuidv7(),
          organizationId: org,
          kind: 'registry_tag_deletion',
          applicationId: null,
          intent: intent(org),
          now: new Date(),
        }),
      ),
    ).rejects.toThrow();
  });

  it('holds the rules in the database, whatever writes there', async () => {
    const org = fixture.organizationId;
    const insert = (kind: string, state: string, result: string | null, ended: boolean) =>
      sql(
        `INSERT INTO external_operations (id, organization_id, kind, intent, state, result, created_at, updated_at, ended_at)
         VALUES ($1, $2, $3, '{}', $4, $5::jsonb, now(), now(), ${ended ? 'now()' : 'NULL'})`,
        [uuidv7(), org, kind, state, result],
      );
    await expect(insert('shell_command', 'pending', null, false)).rejects.toThrow(/kind_check/);
    // A repository configuration change is one (#600).
    await insert('repository_config_change', 'pending', null, false);
    // So are the changes of a backup in its bucket (#229).
    for (const kind of ['backup_upload_start', 'backup_upload_completion', 'backup_removal'])
      await insert(kind, 'pending', null, false);
    await expect(insert('registry_tag_deletion', 'done', null, false)).rejects.toThrow(
      /state_check/,
    );
    await expect(insert('registry_tag_deletion', 'completed', '{}', false)).rejects.toThrow(
      /ended_check/,
    );
    await expect(insert('registry_tag_deletion', 'pending', null, true)).rejects.toThrow(
      /ended_check/,
    );
    await expect(insert('registry_tag_deletion', 'applied', null, false)).rejects.toThrow(
      /result_check/,
    );
  });

  // #600: the Idempotency-Key of a request that records an operation is bound to it.
  it('binds an idempotency key to one operation of its organization, even for requests at once', async () => {
    const operations = fixture.app.get(ExternalOperations);
    const org = fixture.organizationId;
    const replay = {
      key: createHash('sha256').update(uuidv7()).digest('hex'),
      request: 'b'.repeat(64),
    };
    const input = {
      organizationId: org,
      kind: 'registry_tag_deletion' as const,
      applicationId: null,
      intent: intent(org),
    };
    // Two requests at once, each in its own transaction: the key's lock lets one record it.
    const bound = await Promise.all([
      operations.beginOnce(input, replay),
      operations.beginOnce(input, replay),
    ]);
    expect(new Set(bound.map((one) => one.id)).size).toBe(1);
    expect(bound.filter((one) => one.earlier)).toHaveLength(1);
    const [{ id }] = bound;
    expect(await operations.keyed(org, replay)).toBe(id);
    expect(await jobs(id)).toBe(1);
    await expect(
      operations.keyed(org, { ...replay, request: 'c'.repeat(64) }),
    ).rejects.toMatchObject({ code: 'idempotency_key_reused' });
    // Stored as digests beside the intent; another organization never finds it.
    expect(
      (await sql('SELECT intent FROM external_operations WHERE id = $1', [id]))[0]?.['intent'],
    ).toMatchObject({ replay });
    expect(await operations.keyed(fixture.foreignId, replay)).toBeUndefined();
    // Ended unverified, it frees the key.
    await sql(
      "UPDATE external_operations SET state = 'unverified', ended_at = now() WHERE id = $1",
      [id],
    );
    expect(await operations.keyed(org, replay)).toBeUndefined();
  });

  // CodeRabbit on #704: the operation that completed first with a result, in its organization.
  it('finds the earlier operation completed with the same result, whatever its keys order, in its organization only', async () => {
    const completed = async (
      org: string,
      kind: 'registry_tag_deletion' | 'repository_config_change',
      result: object,
      at: Date,
    ) => {
      const id = uuidv7();
      await tenant(org, async () => {
        await store().insert({
          id,
          organizationId: org,
          kind,
          applicationId: null,
          intent: {},
          now: at,
        });
        await store().claim(org, id, at, new Date(at.getTime() + 60_000));
        await store().applied(org, id, result, at, new Date(at.getTime() + 60_000));
        await store().end(org, id, 'completed', at);
      });
      return id;
    };
    const org = fixture.organizationId;
    const pull = {
      via: 'pull_request',
      commitSha: 'c'.repeat(40),
      number: 7,
      url: `u-${uuidv7()}`,
    };
    const first = await completed(
      org,
      'repository_config_change',
      pull,
      new Date(Date.now() - 2000),
    );
    const reordered = { url: pull.url, number: 7, commitSha: pull.commitSha, via: pull.via };
    const second = await completed(org, 'repository_config_change', reordered, new Date());
    const find = (
      organizationId: string,
      kind: 'registry_tag_deletion' | 'repository_config_change',
      except: string,
    ) => tenant(organizationId, () => store().completedWith(organizationId, kind, pull, except));
    expect(await find(org, 'repository_config_change', second)).toBe(first);
    expect(await find(org, 'repository_config_change', first)).toBe(second);
    // Of several, the one that completed first.
    const third = await completed(
      org,
      'repository_config_change',
      pull,
      new Date(Date.now() + 1000),
    );
    expect(await find(org, 'repository_config_change', third)).toBe(first);
    // Another kind, another organization, or another result: none.
    expect(await find(org, 'registry_tag_deletion', second)).toBeUndefined();
    await completed(fixture.foreignId, 'repository_config_change', pull, new Date());
    expect(await find(fixture.foreignId, 'repository_config_change', uuidv7())).toBeDefined();
    expect(
      await tenant(org, () =>
        store().completedWith(org, 'repository_config_change', { ...pull, number: 8 }, second),
      ),
    ).toBeUndefined();
  });

  it('audits one write when two operations with one result complete at once (CodeRabbit on #704)', async () => {
    const org = fixture.organizationId;
    const result = { deleted: [uuidv7()], kept: [], absent: [], failed: [] };
    // Each completion compares its result only once the other has come, or half a second later:
    // without the result's lock, both compare before either has committed.
    let arrived = 0;
    let meet: () => void = () => undefined;
    const met = new Promise<void>((resolve) => (meet = resolve));
    const real = store();
    const compared = new Proxy(real, {
      get(target, property, receiver) {
        if (property === 'completedWith')
          return async (...args: Parameters<ExternalOperationStore['completedWith']>) => {
            if (++arrived === 2) meet();
            await Promise.race([met, sleep(500)]);
            return target.completedWith(...args);
          };
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
      },
    });
    const operations = new ExternalOperations(
      compared,
      fixture.app.get<OperationRecovery>(OPERATION_RECOVERY),
      fixture.app.get(DomainEventBus),
    );
    const audit = (type: string, operation: { id: string }): DomainEvent =>
      createEvent({
        type,
        organizationId: org,
        actor: SYSTEM_ACTOR,
        target: { type: 'operation', id: operation.id },
        payload: { marker: result.deleted[0] ?? '' },
        occurredAt: new Date(),
      });
    operations.register('registry_tag_deletion', {
      intent: (value) => value,
      result: (value) => value ?? undefined,
      apply: () => Promise.resolve(result),
      completed: (operation) => [audit('test.written', operation)],
      repeated: (operation) => [audit('test.repeated', operation)],
      unverified: () => [],
    });
    const input = {
      organizationId: org,
      kind: 'registry_tag_deletion' as const,
      applicationId: null,
      intent: intent(org),
    };
    const ids = [await operations.begin(input), await operations.begin(input)];
    await Promise.all(ids.map((id) => operations.run(org, id)));
    const rows = await sql(
      "SELECT action FROM audit_events WHERE metadata->>'marker' = $1 ORDER BY action",
      [result.deleted[0]],
    );
    expect(rows.map((row) => row['action'])).toEqual(['test.repeated', 'test.written']);
  });

  it("keeps a fixed error in a recovery job the registry's malformed answer failed, never its text (CodeRabbit on #690)", async () => {
    const org = fixture.organizationId;
    const id = await fixture.app.get(ExternalOperations).begin({
      organizationId: org,
      kind: 'registry_tag_deletion',
      applicationId: null,
      intent: intent(org),
    });
    // Its recovery job is due now rather than in two minutes; the app's worker takes it.
    await sql(
      "UPDATE shipkeep_jobs.job SET start_after = now() WHERE name = 'external-operations' AND data->>'operationId' = $1",
      [id],
    );
    await fixture.app.get(ExternalOperationsWorker).start();
    let job: Record<string, unknown> | undefined;
    for (let wait = 0; wait < 150; wait++) {
      job = (
        await sql(
          "SELECT state, output FROM shipkeep_jobs.job WHERE name = 'external-operations' AND data->>'operationId' = $1",
          [id],
        )
      ).at(0);
      if (job?.['state'] === 'retry' || job?.['state'] === 'failed') break;
      await sleep(200);
    }
    // The registry was asked for the tags, answered its malformed body, and the job failed:
    // pg-boss retries it, with the worker's fixed error and nothing of the answer.
    expect(
      asked.some((request) => request.startsWith(`GET /v2/${intent(org).repository}/tags/list`)),
    ).toBe(true);
    expect(job).toMatchObject({ state: 'retry' });
    expect(job?.['output']).toMatchObject({ message: 'external operation not finished' });
    expect(JSON.stringify(job?.['output'])).not.toContain(MARKER);
    expect(await tenant(org, () => store().find(org, id))).toMatchObject({
      state: 'pending',
      attempts: 1,
    });
  });
});
