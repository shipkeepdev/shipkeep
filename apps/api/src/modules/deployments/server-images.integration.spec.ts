import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { create } from '@bufbuild/protobuf';
import { createEvent, SYSTEM_ACTOR } from '@shipkeep/domain';
import {
  type ActionRequest,
  ActionResult_ImageRemovalResult_Outcome as ImageRemoval,
  type ActionResult,
  ActionUpdateSchema,
  OperationState,
} from '@shipkeep/proto-ts';
import { Client } from 'pg';

import { DomainEventBus } from '../../platform/events/domain-event-bus';
import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { auditLog } from '../../testing/audit-log';
import { databaseAllocationRow, databaseRow, insertRow } from '../../testing/database-rows';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { AgentActions } from '../fleet/application/agent-actions';
import { NODE_IMAGE_STORE, type NodeImageStore } from '../fleet/application/ports';

import { DeploymentPipeline } from './application/deployment-pipeline';
import { ServerImages } from './application/server-images';
import { SERVER_IMAGES_QUEUE, ServerImagesQueue } from './infrastructure/server-images-queue';

type Action = ActionRequest['action'];

const digest = (build: string) => `sha256:${build.repeat(64)}`;
/** The image of a build, as the configuration names it and as its server pulls it. */
const image = (build: string, repository = 'ghcr.io/acme/billing') =>
  `${repository}@${digest(build)}`;

/** Its Docker, as far as images go: a container needs its image, and keeps it. */
class FakeDocker {
  readonly images = new Set<string>();
  readonly containers = new Map<string, string>();
  readonly pulls: string[] = [];
  readonly asked: string[] = [];

  do(action: Action): ActionResult['result'] | undefined {
    switch (action.case) {
      case 'pullImage': {
        const { imageRef } = action.value;
        if (!this.images.has(imageRef)) this.pulls.push(imageRef);
        this.images.add(imageRef);
        break;
      }
      case 'createContainer': {
        const { name = '', imageRef = '' } = action.value.spec ?? {};
        if (!this.images.has(imageRef)) return undefined;
        this.containers.set(name, imageRef);
        break;
      }
      case 'removeContainer':
        this.containers.delete(action.value.containerId);
        break;
      case 'removeImage': {
        const { imageRef } = action.value;
        this.asked.push(imageRef);
        const used = [...this.containers.values()].includes(imageRef);
        const outcome = used
          ? ImageRemoval.IN_USE
          : this.images.delete(imageRef)
            ? ImageRemoval.REMOVED
            : ImageRemoval.ABSENT;
        return {
          case: 'imageRemoval',
          value: { $typeName: 'shipkeep.agent.v1.ActionResult.ImageRemovalResult', outcome },
        };
      }
      default:
    }
    return { case: 'containerId', value: 'f'.repeat(64) };
  }
}

/** #217 with the real pipeline, queues and PostgreSQL: old images leave the servers. */
describe('the images of the servers with PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let admin: Client;
  let nodeId: string;
  const docker = new FakeDocker();

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    nodeId = await enrollTestNode(fixture, {
      name: 'edge-images',
      facts: {
        hostname: 'edge-images.example.com',
        architecture: 'amd64',
        cpu_count: 16,
        memory_bytes: 2 ** 36,
        disk_free_bytes: 2 ** 40,
      },
    });
    // Connected for as long as the tests last.
    await admin.query("UPDATE nodes SET last_heartbeat_at = now() + interval '10 minutes'");
  });
  afterAll(async () => {
    await (admin as Client | undefined)?.end();
    await (fixture as typeof fixture | undefined)?.close();
  });
  beforeEach(async () => {
    await admin.query('DELETE FROM shipkeep_jobs.job WHERE name = $1', [SERVER_IMAGES_QUEUE]);
  });

  /** The server does what it is asked. */
  async function work(): Promise<void> {
    const identity = { organizationId: fixture.organizationId, nodeId, serial: '' };
    const actions = fixture.app.get(AgentActions);
    for (const { actionId, action } of await actions.deliverable(identity, new Set())) {
      const result = docker.do(action);
      await actions.record(
        identity,
        create(ActionUpdateSchema, {
          actionId,
          state: result ? OperationState.SUCCEEDED : OperationState.COMPENSATED,
          ...(result ? { result: { result } } : { error: 'action failed' }),
        }),
      );
    }
  }
  async function finish(deploymentId: string): Promise<string | undefined> {
    const pipeline = fixture.app.get(DeploymentPipeline);
    for (
      let round = 0;
      round < 30 && (await pipeline.run(fixture.organizationId, deploymentId)) === 'wait';
      round++
    )
      await work();
    const { rows } = await admin.query<{ state: string }>(
      'SELECT state FROM deployments WHERE id = $1',
      [deploymentId],
    );
    return rows[0]?.state;
  }
  const config = (name: string, build: string, keep?: number) => ({
    version: 1,
    name,
    build: { type: 'image', image: image(build) },
    run: { port: 3000 },
    ...(keep === undefined ? {} : { deploy: { keep_images: keep } }),
  });
  async function application(name: string, build: string, keep?: number): Promise<string> {
    const created = await fixture
      .post(`${fixture.environment}/applications`, 'owner', { config: config(name, build, keep) })
      .expect(201);
    return `${fixture.environment}/applications/${(created.body as { id: string }).id}`;
  }
  async function queue(path: string): Promise<string> {
    const queued = await fixture.post(`${path}/deployments`, 'owner', {}).expect(201);
    return (queued.body as { deployment: { id: string } }).deployment.id;
  }
  /** Saves a configuration that runs this build, then deploys it. */
  async function deploy(path: string, name: string, build: string, keep?: number) {
    const { configSha } = (await fixture.get(path, 'owner').expect(200)).body as {
      configSha: string;
    };
    await fixture
      .post(`${path}/config`, 'owner', {
        expectedConfigSha: configSha,
        config: config(name, build, keep),
      })
      .expect(200);
    const id = await queue(path);
    expect(await finish(id)).toBe('succeeded');
    return id;
  }
  const jobs = async () =>
    (
      await admin.query<{ data: unknown }>(
        "SELECT data FROM shipkeep_jobs.job WHERE name = $1 AND state = 'created'",
        [SERVER_IMAGES_QUEUE],
      )
    ).rows.map(({ data }) => data);
  const recorded = async () =>
    (
      await admin.query<{ reference: string }>(
        'SELECT reference FROM node_images WHERE node_id = $1 ORDER BY reference',
        [nodeId],
      )
    ).rows.map(({ reference }) => reference);
  /** What the queued job does, then what the server answers. */
  async function clean(): Promise<string[]> {
    docker.asked.length = 0;
    await fixture.app.get(ServerImagesQueue).handle({ organizationId: fixture.organizationId });
    await work();
    return [...docker.asked].sort();
  }

  let billing = '';
  const deployments: string[] = [];

  it('go once a deployment has succeeded and newer ones took their place', async () => {
    billing = await application('billing', '1', 2);
    const first = await queue(billing);
    expect(await finish(first)).toBe('succeeded');
    deployments.push(first);
    // Asked with the end of the deployment: what is queued outlives the control plane.
    expect(await jobs()).toEqual([{ organizationId: fixture.organizationId }]);
    for (const build of ['2', '3', '4'])
      deployments.push(await deploy(billing, 'billing', build, 2));
    expect(await recorded()).toEqual(['1', '2', '3', '4'].map((build) => image(build)));

    expect(await clean()).toEqual([image('1'), image('2')]);
    expect([...docker.images].sort()).toEqual([image('3'), image('4')]);
    expect(await recorded()).toEqual([image('3'), image('4')]);
    const audited = await auditLog().findMany({ where: { action: 'fleet.node.image_removed' } });
    expect(audited.map(({ targetId, metadata }) => [targetId, metadata])).toEqual(
      ['1', '2'].map((build) => [
        nodeId,
        { image: image(build), actionId: expect.any(String) as string },
      ]),
    );
    // Nothing is left to ask.
    expect(await clean()).toEqual([]);
  });

  it('come back with a rollback, and stay while it is under way', async () => {
    const rolledBack = await fixture
      .post(`${billing}/deployments/${deployments[0] ?? ''}/rollback`, 'owner', {})
      .expect(201);
    const id = (rolledBack.body as { deployment: { id: string } }).deployment.id;
    const before = docker.pulls.length;
    expect(await finish(id)).toBe('succeeded');
    // Its image had left the server: it was pulled again, before its container was created.
    expect(docker.pulls.slice(before)).toEqual([image('1')]);
    // The one that was rolled back is what a rollback goes to next; the one before it goes.
    expect(await clean()).toEqual([image('3')]);

    // Back to build 2, whose image is gone: pulled, and needed by nothing that has succeeded yet.
    const again = await fixture
      .post(`${billing}/deployments/${deployments[1] ?? ''}/rollback`, 'owner', {})
      .expect(201);
    const next = (again.body as { deployment: { id: string } }).deployment.id;
    const pipeline = fixture.app.get(DeploymentPipeline);
    while (!docker.images.has(image('2'))) {
      await pipeline.run(fixture.organizationId, next);
      await work();
    }
    expect(await clean()).toEqual([]);
    expect(await finish(next)).toBe('succeeded');
    expect([...docker.containers.values()]).toEqual([image('2')]);
    // Build 4 would go. A rollback to it that has only been asked for keeps it, until it is given up.
    const asked = await fixture
      .post(`${billing}/deployments/${deployments[3] ?? ''}/rollback`, 'owner', {})
      .expect(201);
    const given = (asked.body as { deployment: { id: string } }).deployment.id;
    expect(await clean()).toEqual([]);
    await fixture.post(`${billing}/deployments/${given}/cancel`, 'owner', {}).expect(200);
    expect(await clean()).toEqual([image('4')]);
  });

  it('stay while another application keeps them, and go with the last one', async () => {
    const ledger = await application('ledger', '5', 2);
    expect(await finish(await queue(ledger))).toBe('succeeded');
    await deploy(billing, 'billing', '5', 2);
    for (const build of ['6', '7']) await deploy(billing, 'billing', build, 2);
    expect(await clean()).toEqual([image('1'), image('2')]);
    expect(docker.images.has(image('5'))).toBe(true);

    // Deleted, with its containers: its images are nobody's.
    const id = ledger.split('/').at(-1) ?? '';
    await admin.query('DELETE FROM shipkeep_jobs.job WHERE name = $1', [SERVER_IMAGES_QUEUE]);
    for (const [container, held] of docker.containers)
      if (held === image('5')) docker.containers.delete(container);
    await admin.query('DELETE FROM applications WHERE id = $1', [id]);
    await fixture.app.get(DomainEventBus).publish([
      createEvent({
        type: 'application.deleted',
        organizationId: fixture.organizationId,
        actor: SYSTEM_ACTOR,
        target: { type: 'application', id },
        payload: {},
      }),
    ]);
    expect(await jobs()).toEqual([{ organizationId: fixture.organizationId }]);
    expect(await clean()).toEqual([image('5')]);
  });

  it('that something else on the server uses are asked for again a day later only', async () => {
    await deploy(billing, 'billing', '8', 2);
    docker.containers.set('someone-elses', image('6'));
    expect(await clean()).toEqual([image('6')]);
    expect(docker.images.has(image('6'))).toBe(true);
    expect(await recorded()).toContain(image('6'));
    expect(await clean()).toEqual([]);
    docker.containers.delete('someone-elses');
    await admin.query(
      "UPDATE node_images SET removal_asked_at = now() - interval '25 hours' WHERE reference = $1",
      [image('6')],
    );
    expect(await clean()).toEqual([image('6')]);
    expect(await recorded()).not.toContain(image('6'));
  });

  it('are asked of no agent that does not know the action', async () => {
    const version = (to: string) =>
      admin.query(
        "UPDATE nodes SET facts = facts || jsonb_build_object('agent_version', $1::text)",
        [to],
      );
    await deploy(billing, 'billing', '9', 2);
    await version('0.1.0-beta.3');
    expect(await clean()).toEqual([]);
    const { rows } = await admin.query(
      "SELECT 1 FROM agent_actions WHERE kind = 'removeImage' AND state = 'queued'",
    );
    expect(rows).toEqual([]);
    await version('0.1.0');
    expect(await clean()).toEqual([image('7')]);
  });

  it('are left alone while the organization is suspended', async () => {
    await deploy(billing, 'billing', 'a', 2);
    await admin.query(
      "UPDATE organizations SET suspension_reason = 'abuse', suspended_at = now() WHERE id = $1",
      [fixture.organizationId],
    );
    expect(await clean()).toEqual([]);
    await admin.query(
      'UPDATE organizations SET suspension_reason = NULL, suspended_at = NULL WHERE id = $1',
      [fixture.organizationId],
    );
    expect(await clean()).toEqual([image('8')]);
  });

  it('of a database are the one it runs, and the one before its update until that has ended', async () => {
    const [old, newer] = [`postgres@${digest('b')}`, `postgres@${digest('c')}`];
    const database = databaseRow(fixture, {
      name: 'billing-db',
      state: 'updating',
      image: `postgres:18.8-trixie@${digest('c')}`,
      previous_image: `postgres:18.7-trixie@${digest('b')}`,
    });
    await insertRow(admin, 'databases', database);
    await insertRow(admin, 'allocations', databaseAllocationRow(database, nodeId));
    const store = fixture.app.get<NodeImageStore>(NODE_IMAGE_STORE);
    for (const reference of [old, newer]) {
      docker.images.add(reference);
      await fixture.app
        .get(PrismaUnitOfWork)
        .runTenant(fixture.organizationId, () =>
          store.pulled(fixture.organizationId, nodeId, reference, new Date()),
        );
    }
    expect(await clean()).toEqual([]);
    await admin.query(
      "UPDATE databases SET state = 'running', previous_image = NULL WHERE id = $1",
      [database.id],
    );
    expect(await clean()).toEqual([old]);
    expect(docker.images.has(newer)).toBe(true);
  });

  it('keep the answer of a removal asked for before a pull from forgetting that pull', async () => {
    const store = fixture.app.get<NodeImageStore>(NODE_IMAGE_STORE);
    const reference = image('d');
    const tenant = <T>(read: () => Promise<T>) =>
      fixture.app.get(PrismaUnitOfWork).runTenant(fixture.organizationId, read);
    const action = '0192f0c0-0000-7000-8000-000000000001';
    await tenant(async () => {
      await store.pulled(fixture.organizationId, nodeId, reference, new Date());
      await store.removalAsked(fixture.organizationId, nodeId, reference, action, new Date());
      await store.pulled(fixture.organizationId, nodeId, reference, new Date());
      await store.gone(fixture.organizationId, nodeId, action);
    });
    expect(await recorded()).toContain(reference);
    await admin.query('DELETE FROM node_images WHERE reference = $1', [reference]);
  });

  it('that the servers pulled before they were recorded are found by the migration', async () => {
    const sql = await readFile(
      join(__dirname, '../../../prisma/migrations/20261220210000_node_images/migration.sql'),
      'utf8',
    );
    const backfill = sql.slice(sql.indexOf('INSERT INTO node_images'));
    const { rows } = await admin.query<{ id: string }>(
      'SELECT id FROM releases WHERE application_id = $1 ORDER BY number',
      [billing.split('/').at(-1)],
    );
    // As releases name images; their trigger keeps them as they are otherwise.
    const written: [string, string][] = [
      ['nginx', 'nginx'],
      ['docker.io/library/nginx:1.27', 'nginx'],
      ['index.docker.io/acme/api:latest', 'acme/api'],
      [`registry.example.com:5000/acme/api@${digest('1')}`, 'registry.example.com:5000/acme/api'],
      ['localhost:5000/api:2', 'localhost:5000/api'],
    ];
    expect(rows.length).toBeGreaterThanOrEqual(written.length);
    await admin.query('SET session_replication_role = replica');
    for (const [index, [name]] of written.entries())
      await admin.query('UPDATE releases SET image = $2 WHERE id = $1', [rows[index]?.id, name]);
    await admin.query('SET session_replication_role = origin');
    await admin.query('DELETE FROM node_images');
    await admin.query(backfill);
    const found = (await recorded()).map((reference) => reference.replace(/@.*/, ''));
    for (const [, name] of written) expect(found).toContain(name);
    // The database's too, with the one it may go back to.
    expect(await recorded()).toContain(`postgres@${digest('c')}`);
    // Running it again changes nothing.
    const before = await recorded();
    await admin.query(backfill);
    expect(await recorded()).toEqual(before);
  });

  it('are read of one organization only', async () => {
    const other = '0190f5a8-7b1c-7e2d-8f3a-0000000000ee';
    const held = await fixture.app
      .get(PrismaUnitOfWork)
      .runTenant(other, () =>
        fixture.app.get<NodeImageStore>(NODE_IMAGE_STORE).held(fixture.organizationId, [nodeId]),
      );
    expect(held).toEqual([]);
    expect(await fixture.app.get(ServerImages).clean(other)).toBe(false);
  });
});
