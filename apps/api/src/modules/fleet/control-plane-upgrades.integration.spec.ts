import { create, fromBinary } from '@bufbuild/protobuf';
import {
  ActionRequestSchema,
  ActionUpdateSchema,
  CollectFactsSchema,
  OperationState,
} from '@shipkeep/proto-ts';

import { auditLog } from '../../testing/audit-log';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { keepConnected } from '../../testing/keep-connected';
import { type TenantActor, tenantHttpFixture } from '../../testing/tenant-http';

import { AgentActions } from './application/agent-actions';
import { CONTROL_PLANE_VERSION } from './application/agent-upgrades';
import {
  AGENT_ACTION_STORE,
  type AgentActionStore,
  CONTROL_PLANE_RELEASES,
  type ControlPlaneReleases,
} from './application/ports';
import { releasesOf } from './infrastructure/github-control-plane-releases';

const file = (name: string) => ({ name, state: 'uploaded' });
const BUNDLE = 'shipkeep-control-plane_0.1.0.tar.gz';
const RELEASES = releasesOf(
  JSON.stringify([
    {
      tag_name: 'v0.1.0',
      draft: false,
      prerelease: false,
      assets: [file(BUNDLE), file(`${BUNDLE}.sigstore.json`)],
    },
  ]),
);
const SIGNATURE = new TextEncoder().encode(
  '{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json"}',
);

/** ADR 0028, section 3: the control plane's own upgrade over HTTP, against PostgreSQL. */
describe('the upgrade of the control plane', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let disconnect: (() => void) | undefined;
  let edge: string;
  let panel: string;
  const read = async (actor: TenantActor = 'owner') =>
    (await fixture.get(`${fixture.root}/control-plane`, actor).expect(200)).body as {
      machine: { upgrade: object | null } | null;
    };
  const confirm = (target: string, name: string, actor: TenantActor = 'owner') =>
    fixture.post(`${fixture.root}/confirmations`, actor, {
      action: 'control_plane.upgrade',
      target,
      name,
    });
  const token = async (actor: TenantActor = 'owner') =>
    ((await confirm(panel, 'panel', actor).expect(201)).body as { token: string }).token;
  const upgrade = (body: object, actor: TenantActor = 'owner') =>
    fixture.post(`${fixture.root}/control-plane/upgrades`, actor, body);

  beforeAll(async () => {
    const releases: ControlPlaneReleases = {
      list: () => Promise.resolve(RELEASES),
      signature: () => Promise.resolve(SIGNATURE),
    };
    fixture = await tenantHttpFixture([
      { token: CONTROL_PLANE_VERSION, value: '0.1.0-beta.4' },
      { token: CONTROL_PLANE_RELEASES, value: releases },
    ]);
  });
  afterAll(async () => {
    disconnect?.();
    await fixture.close();
  });

  it('is nothing to an organization whose servers do not run the control plane', async () => {
    edge = await enrollTestNode(fixture, {
      name: 'edge-1',
      facts: { hostname: 'edge-1.example.com', role: 'server' },
    });
    expect(await read()).toEqual({ version: '0.1.0-beta.4', machine: null });
    await confirm(edge, 'edge-1').expect(404);
    await upgrade({ version: '0.1.0', confirmation: 'x' }).expect(404);
  });

  it('shows its machine to who manages the servers of that organization alone', async () => {
    panel = await enrollTestNode(fixture, {
      name: 'panel',
      facts: { hostname: 'panel.example.com', role: 'control-plane-only' },
    });
    disconnect = keepConnected(fixture.app, fixture.organizationId, [panel, edge]);
    for (const actor of ['owner', 'admin'] as const)
      expect(await read(actor)).toEqual({
        version: '0.1.0-beta.4',
        machine: {
          nodeId: panel,
          name: 'panel',
          release: {
            version: '0.1.0',
            notesUrl: 'https://github.com/shipkeepdev/shipkeep/releases/tag/v0.1.0',
          },
          releasesRead: true,
          obstacle: null,
          upgrade: null,
        },
      });
    for (const actor of ['member', 'projectAdmin', 'outsider'] as const)
      await fixture.get(`${fixture.root}/control-plane`, actor).expect(404);
    const foreign = `/api/v1/organizations/${fixture.foreignId}/control-plane`;
    expect((await fixture.get(foreign).expect(200)).body).toEqual({
      version: '0.1.0-beta.4',
      machine: null,
    });
  });

  it('is asked by an owner, with the name of its machine and the release it saw', async () => {
    // An admin manages servers, and never the control plane itself.
    for (const actor of ['admin', 'member', 'outsider'] as const) {
      await confirm(panel, 'panel', actor).expect(404);
      await upgrade({ version: '0.1.0', confirmation: 'x' }, actor).expect(404);
    }
    await confirm(panel, 'edge-1').expect(400);
    // Another server of the organization is no target of it.
    await confirm(edge, 'edge-1').expect(404);

    const confirmation = await token();
    await upgrade({ version: '0.1.0' }).expect(400);
    for (const version of ['0.1.0; rm -rf /', '../0.1.0', 'latest', '', 7, ['0.1.0']])
      await upgrade({ version, confirmation }).expect(400);
    await upgrade({ version: '0.1.0', confirmation, imageRefs: ['evil'] }).expect(400);
    expect((await upgrade({ version: '0.1.1', confirmation }).expect(409)).body).toMatchObject({
      code: 'control_plane_upgrade_version_changed',
    });
    // A token for the removal of the same server does not upgrade anything.
    const removal = await fixture
      .post(`${fixture.root}/confirmations`, 'owner', {
        action: 'node.remove',
        target: panel,
        name: 'panel',
      })
      .expect(201);
    const other = (removal.body as { token: string }).token;
    expect(
      (await upgrade({ version: '0.1.0', confirmation: other }).expect(400)).body,
    ).toMatchObject({ code: 'confirmation_rejected' });
    expect((await read()).machine?.upgrade).toBeNull();
  });

  it('queues one action when two owners ask at once, and says how it ended', async () => {
    // Another action of the server does not hold it: an upgrade loses nothing that is under way.
    const actions = fixture.app.get(AgentActions);
    const { organizationId } = fixture;
    await actions.enqueue({
      organizationId,
      nodeId: panel,
      idempotencyKey: 'facts:beside',
      action: { case: 'collectFacts', value: create(CollectFactsSchema, {}) },
      deadline: new Date(Date.now() + 60_000),
      actor: { kind: 'system' },
    });
    // Two accounts: one account's requests wait for each other already.
    await fixture.database.runTenant(organizationId, () =>
      fixture.database.client.membership.updateMany({
        where: { userId: fixture.actors.admin.id },
        data: { orgRole: 'owner' },
      }),
    );
    const owners = ['owner', 'admin'] as const;
    const tokens = [await token(owners[0]), await token(owners[1])];
    const answers = await Promise.all(
      owners.map((actor, index) =>
        upgrade({ version: '0.1.0', confirmation: tokens[index] }, actor),
      ),
    );
    expect(answers.map((answer) => answer.status).sort()).toEqual([202, 409]);
    const refused = answers.find((answer) => answer.status === 409);
    expect(refused?.body).toMatchObject({ code: 'control_plane_upgrade_running' });
    const first = answers.findIndex((answer) => answer.status === 202);
    const asked = owners[first] ?? 'owner';
    const { id } = answers[first]?.body as { id: string };
    expect(await read()).toMatchObject({
      machine: { upgrade: { id, version: '0.1.0', state: 'running', reason: null, endedAt: null } },
    });

    const sent = await actions.deliverable(
      { organizationId, nodeId: panel, serial: '' },
      new Set(),
    );
    const request = sent.find((one) => one.actionId === id);
    expect(request?.action).toMatchObject({
      case: 'upgradeControlPlane',
      value: { version: '0.1.0', cosignBundle: { bundleJson: SIGNATURE } },
    });
    expect(
      (await actions.deliverable({ organizationId, nodeId: edge, serial: '' }, new Set())).length,
    ).toBe(0);
    const stored = await fixture.database.runTenant(organizationId, () =>
      fixture.app
        .get<AgentActionStore>(AGENT_ACTION_STORE)
        .findByKey(organizationId, panel, request?.idempotencyKey ?? ''),
    );
    const { action } = fromBinary(ActionRequestSchema, stored?.payload ?? new Uint8Array());
    expect(action.case === 'upgradeControlPlane' ? action.value.imageRefs : null).toEqual({});

    // What the agent says of it, again after the control plane came back on its former database.
    await actions.record(
      { organizationId, nodeId: panel, serial: '' },
      create(ActionUpdateSchema, {
        actionId: id,
        state: OperationState.COMPENSATED,
        error:
          'the new version did not start, or its migrations failed; the previous version runs again',
      }),
    );
    expect(await read('admin')).toMatchObject({
      machine: {
        release: { version: '0.1.0' },
        upgrade: { state: 'rolled_back', reason: 'control_plane_migration_failed' },
      },
    });
    const events = await auditLog().findMany({
      where: { action: 'fleet.control_plane_upgrade.requested' },
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      organizationId,
      actorId: fixture.actors[asked].id,
      targetType: 'node',
      targetId: panel,
      metadata: { from: '0.1.0-beta.4', to: '0.1.0', actionId: id },
    });
    expect(
      await auditLog().count({ where: { action: 'fleet.action.compensated', targetId: id } }),
    ).toBe(1);

    // And it can be asked again, with a new confirmation: a token is spent once.
    await upgrade({ version: '0.1.0', confirmation: tokens[first] }, asked).expect(400);
    await upgrade({ version: '0.1.0', confirmation: await token() }).expect(202);
  });
});
