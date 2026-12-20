import { fromBinary, toBinary } from '@bufbuild/protobuf';
import { type DomainEvent, InvalidInputError, NotFoundError, Secret } from '@shipkeep/domain';
import { type ActionRequest, UpgradeControlPlaneSchema } from '@shipkeep/proto-ts';

import type { DomainEventBus } from '../../../platform/events/domain-event-bus';
import type { ConfirmationVerifier } from '../../confirmations/application/confirmation-verifier';
import type { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { ResourceSecurityContext } from '../../identity/application/resource-security-context';
import type { TenantAccess } from '../../organizations/application/tenant-access';
import { parseReleaseVersion } from '../domain/agent-upgrade';
import {
  CONTROL_PLANE_UPGRADE_MS,
  type ControlPlaneRelease,
  type ControlPlaneUpgradeAction,
} from '../domain/control-plane-upgrade';
import type { NodeRecord } from '../domain/node';

import type { AgentActions } from './agent-actions';
import { ControlPlaneUpgrades } from './control-plane-upgrades';
import { MemoryNodeStore, RecordingTransaction } from './fakes.spec-helpers';
import type { AgentActionStore, ControlPlaneReleases } from './ports';

const NOW = new Date('2026-12-20T12:00:00Z');
const ORG = '0190f5a8-7b1c-7e2d-8f3a-0123456789ab';
const OTHER = '0190f5a8-7b1c-7e2d-8f3a-0123456789ad';
const USER = '0190f5a8-7b1c-7e2d-8f3a-0123456789ac';
const PANEL = '0190f5a8-7b1c-7e2d-8f3a-00000000000a';
const EDGE = '0190f5a8-7b1c-7e2d-8f3a-00000000000b';
const ACTION = '0190f5a8-7b1c-7e2d-8f3a-0000000000f1';
const context = { userId: USER, ip: '203.0.113.7' } as ResourceSecurityContext;
const SIGNATURE = new TextEncoder().encode('{"mediaType":"bundle"}');
const TOKEN = new Secret('confirmation');

const release = (text: string): ControlPlaneRelease => {
  const version = parseReleaseVersion(text);
  if (!version) throw new Error(text);
  return { version, prerelease: text.includes('-') };
};

function setup(options: { version?: string; facts?: Record<string, string> } = {}) {
  const nodes = new MemoryNodeStore();
  const transaction = new RecordingTransaction();
  const published: DomainEvent[] = [];
  const asked: string[] = [];
  const steps: string[] = [];
  const queued: { idempotencyKey: string; deadline: Date; action: ActionRequest['action'] }[] = [];
  const state: {
    releases: readonly ControlPlaneRelease[] | null;
    signature: Uint8Array | null;
    action: ControlPlaneUpgradeAction | undefined;
    denied: string[];
    confirmed: boolean;
    /** What happens while GitHub is read. */
    meanwhile: () => void;
  } = {
    releases: [release('0.1.0'), release('0.2.0'), release('0.3.0-beta.1')],
    signature: SIGNATURE,
    action: undefined,
    denied: [],
    confirmed: true,
    meanwhile: () => undefined,
  };
  const releases: ControlPlaneReleases = {
    list: () => {
      expect(transaction.current).toBe('none');
      asked.push('list');
      return Promise.resolve(state.releases);
    },
    signature: (version) => {
      expect(transaction.current).toBe('none');
      asked.push(version.text);
      state.meanwhile();
      return Promise.resolve(state.signature);
    },
  };
  const service = new ControlPlaneUpgrades(
    options.version ?? '0.1.0',
    releases,
    nodes,
    {
      latestControlPlaneUpgrade: (organizationId: string, nodeId: string) =>
        Promise.resolve(organizationId === ORG && nodeId === PANEL ? state.action : undefined),
    } as unknown as AgentActionStore,
    transaction,
    {
      enqueue: (input: (typeof queued)[number]) => {
        steps.push('enqueue');
        queued.push(input);
        return Promise.resolve({ id: ACTION, created: true });
      },
    } as unknown as AgentActions,
    {
      consume: (_token: Secret, request: object, userId: string) => {
        steps.push(`confirm:${JSON.stringify(request)}:${userId}`);
        return state.confirmed
          ? Promise.resolve('confirmation-id')
          : Promise.reject(new InvalidInputError('confirmation_rejected', 'No.'));
      },
    } as unknown as ConfirmationVerifier,
    {
      run: (_context: unknown, work: () => Promise<unknown>) => work(),
    } as unknown as AccountMutationAuthority,
    {
      require: (_userId: string, permission: string) => {
        steps.push(`require:${permission}`);
        return state.denied.includes(permission)
          ? Promise.reject(new NotFoundError('resource'))
          : Promise.resolve();
      },
    } as unknown as TenantAccess,
    {
      publish: (batch: DomainEvent[]) => {
        published.push(...batch);
        return Promise.resolve();
      },
    } as unknown as DomainEventBus,
  );
  const node = (id: string, name: string, facts: Record<string, string>, organizationId = ORG) => {
    nodes.nodes.push({
      id,
      organizationId,
      name,
      status: 'ready',
      labels: {},
      facts,
      publicAddresses: [],
      leaseEpoch: 1,
      createdAt: new Date(0),
      lastHeartbeatAt: NOW,
    });
  };
  node(EDGE, 'edge-1', { role: 'server', agent_version: '0.1.0' });
  node(PANEL, 'panel', { role: 'control-plane-only', agent_version: '0.1.0', ...options.facts });
  /** The control plane's machine, as its next report changes it. */
  const change = (changes: Partial<NodeRecord>) => {
    const index = nodes.nodes.findIndex((one) => one.id === PANEL);
    const panel = nodes.nodes.at(index);
    if (panel) nodes.nodes[index] = { ...panel, ...changes };
  };
  const start = (version = '0.2.0') => service.start(context, ORG, version, TOKEN, NOW);
  return { service, nodes, state, published, asked, steps, queued, node, change, start };
}

/** An upgrade to 0.2.0 as the queue holds it. */
const action = (changes: Partial<ControlPlaneUpgradeAction> = {}): ControlPlaneUpgradeAction => ({
  id: ACTION,
  idempotencyKey: `cp:0.2.0:${ACTION}`,
  state: 'running',
  error: null,
  deadline: new Date(NOW.getTime() + 60_000),
  createdAt: NOW,
  completedAt: null,
  ...changes,
});

describe('ControlPlaneUpgrades', () => {
  it('shows the machine, the newest release and the last upgrade to who manages servers', async () => {
    const t = setup();
    t.state.action = action({
      state: 'compensated',
      error:
        'the new version did not start, or its migrations failed; the previous version runs again',
      completedAt: NOW,
    });
    expect(await t.service.overview(context, ORG, NOW)).toEqual({
      version: '0.1.0',
      machine: {
        nodeId: PANEL,
        name: 'panel',
        release: {
          version: '0.2.0',
          notesUrl: 'https://github.com/shipkeepdev/shipkeep/releases/tag/v0.2.0',
        },
        releasesRead: true,
        obstacle: null,
        upgrade: {
          id: ACTION,
          version: '0.2.0',
          state: 'rolled_back',
          reason: 'control_plane_migration_failed',
          requestedAt: NOW,
          endedAt: NOW,
        },
      },
    });
    expect(t.steps).toEqual(['require:node.manage']);
    t.state.denied = ['node.manage'];
    await expect(t.service.overview(context, ORG, NOW)).rejects.toMatchObject({
      kind: 'not_found',
    });
  });

  it('tells an organization without the machine nothing but the version', async () => {
    const t = setup();
    t.node(PANEL.replace(/a$/, 'c'), 'theirs', { role: 'server' }, OTHER);
    expect(await t.service.overview(context, OTHER, NOW)).toEqual({
      version: '0.1.0',
      machine: null,
    });
    await expect(t.service.start(context, OTHER, '0.2.0', TOKEN, NOW)).rejects.toMatchObject({
      kind: 'not_found',
    });
    // GitHub was not even asked.
    expect(t.asked).toEqual([]);
    expect(t.queued).toEqual([]);

    // A machine that was removed is not there either.
    await t.nodes.remove(ORG, PANEL);
    expect((await t.service.overview(context, ORG, NOW)).machine).toBeNull();
  });

  it('says what keeps the machine from being upgraded, and when GitHub could not be read', async () => {
    const old = setup({ facts: { agent_version: '0.1.0-beta.3' } });
    expect((await old.service.overview(context, ORG, NOW)).machine?.obstacle).toBe(
      'agent_outdated',
    );
    const t = setup();
    t.state.releases = null;
    const later = new Date(NOW.getTime() + 20_000);
    expect((await t.service.overview(context, ORG, later)).machine).toMatchObject({
      obstacle: 'not_connected',
      release: null,
      releasesRead: false,
    });
  });

  it('offers nothing to a development build, and asks GitHub nothing', async () => {
    const t = setup({ version: 'dev' });
    expect(await t.service.overview(context, ORG, NOW)).toMatchObject({
      version: 'dev',
      machine: { release: null, releasesRead: true },
    });
    await expect(t.start()).rejects.toMatchObject({ code: 'control_plane_upgrade_unavailable' });
    expect(t.asked).toEqual([]);
  });

  it('queues the release for the machine, with its signature and no image, audited', async () => {
    const t = setup();
    expect(await t.start()).toEqual({
      id: ACTION,
      version: '0.2.0',
      state: 'running',
      reason: null,
      requestedAt: NOW,
      endedAt: null,
    });
    const sent = t.queued.at(0);
    expect(t.queued.slice(1)).toEqual([]);
    expect(sent).toMatchObject({
      organizationId: ORG,
      nodeId: PANEL,
      deadline: new Date(NOW.getTime() + CONTROL_PLANE_UPGRADE_MS),
    });
    expect(sent?.idempotencyKey).toMatch(/^cp:0\.2\.0:[0-9a-f-]{36}$/);
    if (sent?.action.case !== 'upgradeControlPlane') throw new Error('another action');
    const value = fromBinary(
      UpgradeControlPlaneSchema,
      toBinary(UpgradeControlPlaneSchema, sent.action.value),
    );
    expect([value.version, value.cosignBundle?.bundleJson, value.imageRefs]).toEqual([
      '0.2.0',
      SIGNATURE,
      {},
    ]);
    expect(
      t.published.map((event) => [event.type, event.actor, event.target, event.payload]),
    ).toEqual([
      [
        'fleet.control_plane_upgrade.requested',
        { kind: 'user', id: USER, ip: '203.0.113.7' },
        { type: 'node', id: PANEL },
        { from: '0.1.0', to: '0.2.0', actionId: ACTION, confirmationId: 'confirmation-id' },
      ],
    ]);
    // The permission is asked again once GitHub was read, then the token is spent.
    expect(t.steps).toEqual([
      'require:control_plane.upgrade',
      'require:control_plane.upgrade',
      `confirm:${JSON.stringify({ organizationId: ORG, action: 'control_plane.upgrade', target: PANEL })}:${USER}`,
      'enqueue',
    ]);
    expect(t.nodes.locked).toEqual([`${ORG}/${PANEL}`]);
  });

  it('refuses anything but the release offered now', async () => {
    const refused = async (change: (t: ReturnType<typeof setup>) => void, version?: string) => {
      const t = setup();
      change(t);
      const error: unknown = await t.start(version).catch((reason: unknown) => reason);
      expect(t.queued).toEqual([]);
      expect(t.published).toEqual([]);
      expect(t.steps.some((step) => step.startsWith('confirm'))).toBe(false);
      return (error as { code?: string }).code;
    };
    const nothing = () => undefined;
    // An older one, one that is not out, and a prerelease on a stable installation.
    for (const version of ['0.1.0', '0.1.1', '0.4.0', '0.3.0-beta.1'])
      expect(await refused(nothing, version)).toBe('control_plane_upgrade_version_changed');
    expect(await refused((t) => (t.state.releases = [release('0.1.0')]))).toBe(
      'control_plane_upgrade_not_needed',
    );
    expect(await refused((t) => (t.state.releases = null))).toBe(
      'control_plane_release_unavailable',
    );
    expect(await refused((t) => (t.state.signature = null))).toBe(
      'control_plane_release_unavailable',
    );
  });

  it('refuses a machine that cannot take it, also when that happens while GitHub is read', async () => {
    const changes: [string, (t: ReturnType<typeof setup>) => void][] = [
      ['control_plane_upgrade_running', (t) => (t.state.action = action())],
      [
        'control_plane_not_connected',
        (t) => {
          t.change({ lastHeartbeatAt: new Date(0) });
        },
      ],
      [
        'control_plane_agent_outdated',
        (t) => {
          t.change({ facts: { role: 'control-plane-only', agent_version: '0.1.0-beta.3' } });
        },
      ],
    ];
    for (const [code, change] of changes)
      for (const meanwhile of [false, true]) {
        const t = setup();
        if (meanwhile)
          t.state.meanwhile = () => {
            change(t);
          };
        else change(t);
        await expect(t.start(), `${code} ${String(meanwhile)}`).rejects.toMatchObject({ code });
        expect(t.queued).toEqual([]);
        expect(t.steps.some((step) => step.startsWith('confirm'))).toBe(false);
      }
  });

  it('can be asked again once the last one ended, or its machine never answered', async () => {
    for (const last of [
      action({ state: 'compensated', error: 'action failed', completedAt: NOW }),
      action({ state: 'expired', completedAt: NOW }),
      action({ deadline: new Date(NOW.getTime() - 1) }),
    ]) {
      const t = setup();
      t.state.action = last;
      await t.start();
      expect(t.queued).toHaveLength(1);
    }
  });

  it('keeps out an API token, who is no owner any more, and a token for something else', async () => {
    const t = setup();
    await expect(
      t.service.start(
        { ...context, apiCredential: { id: 'x', value: new Secret('x') } },
        ORG,
        '0.2.0',
        TOKEN,
        NOW,
      ),
    ).rejects.toMatchObject({ code: 'authentication_failed' });
    expect(t.steps).toEqual([]);
    t.state.meanwhile = () => {
      t.state.denied = ['control_plane.upgrade'];
    };
    await expect(t.start()).rejects.toMatchObject({ kind: 'not_found' });
    t.state.denied = [];
    t.state.meanwhile = () => undefined;
    t.state.confirmed = false;
    await expect(t.start()).rejects.toMatchObject({ code: 'confirmation_rejected' });
    expect(t.queued).toEqual([]);
    expect(t.published).toEqual([]);
  });
});
