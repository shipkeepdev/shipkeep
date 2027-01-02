import type { ShipkeepConfig } from '@shipkeep/config-schema';
import { ConflictError, type DomainEvent, InvalidInputError, Secret, stop } from '@shipkeep/domain';

import type { DomainEventBus } from '../../../platform/events/domain-event-bus';
import type { ApplicationStore } from '../../apps/application/ports';
import type { RegistryCredentialStore } from '../../registries/application/ports';
import type { RegistryGrants } from '../../registries/application/registry-grants';
import type { RegistryLogin } from '../../registries/domain/registry-credential';
import type { SecretStore } from '../../secrets/application/ports';
import { databasesMissing, type ReferencedDatabase } from '../domain/databases';
import type { StepOutcome } from '../domain/pipeline';
import { nodeLoads, type NodeView } from '../domain/placement';
import type { EnvironmentOnServer } from '../domain/private-addresses';
import type { DeploymentRecord, Release } from '../domain/release';

import { dockerVolumeName, type StoredVolume } from '../domain/volumes';

import { ApplicationRoutes } from './application-routes';
import { ApplicationVolumes } from './application-volumes';
import { VolumeRestoring } from './volume-restoring';
import { DeploymentPipeline } from './deployment-pipeline';
import type { PrivateAddresses } from './private-addresses';
import { WorkloadNetworks } from './workload-networks';
import type {
  ActionQueue,
  DeploymentStore,
  DeploymentTransaction,
  ImageResolver,
  PipelineStore,
  StoredAllocation,
  VolumeStore,
} from './ports';

type QueuedAction = Parameters<ActionQueue['enqueue']>[0];
type ActionOrigin = QueuedAction['origin'];

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const APP = '0190f5a8-7b1c-7e2d-8f3a-0123456789ab';
const NODE = '0190f5a8-7b1c-7e2d-8f3a-00000000000a';
const DIGEST = `sha256:${'c'.repeat(64)}`;
const NOW = new Date('2026-11-05T12:00:00Z');
/** One CPU and 512 MiB: what an application without `resources` runs under (#301). */
const DEFAULT_LIMITS = { cpuMillis: 1000, memoryBytes: 536_870_912 };

const READY_FACTS = { architecture: 'amd64', cpu_count: 2, memory_bytes: 2 ** 32 };

const config: ShipkeepConfig = {
  version: 1,
  name: 'billing-api',
  build: { type: 'image', image: 'ghcr.io/acme/billing:1.4.2' },
  run: { port: 3000, healthcheck: { path: '/health' } },
  domains: ['api.acme.example.com'],
  secrets: ['DATABASE_URL'],
};

function world(
  options: {
    nodes?: NodeView[];
    secrets?: string[];
    resolve?: ImageResolver['resolve'];
    /** Registry credentials the organization stored, by registry host. */
    logins?: Record<string, RegistryLogin>;
    /** Replaces the read of stored credentials, to make it fail. */
    login?: RegistryCredentialStore['login'];
    trigger?: DeploymentRecord['trigger'];
    /** The configuration of the release, when the default one does not fit the case. */
    config?: ShipkeepConfig;
    /** The plan of the deployment; a new release that starts replicas by default. */
    plan?: DeploymentRecord['plan'];
    /** What happens while this placement waits for another one to finish. */
    whileWaitingForTheLock?: () => void;
    /** Replicas of the release that serves when the deployment starts. */
    serving?: StoredAllocation[];
    /** Replicas of other applications, counted in the load of their node. */
    neighbours?: Pick<StoredAllocation, 'nodeId' | 'cpuMillis' | 'memoryBytes'>[];
    /** Hostnames the store frees each time the pipeline offers the application's domains. */
    freed?: string[];
    /** The installation's container pool (ADR 0034); off by default. */
    pool?: string;
    /** The environment's zone; one the agent would refuse is undefined. */
    zone?: string;
    /** How the environment stands on each server, by node id; nothing of it runs anywhere by default. */
    environment?: ReadonlyMap<string, EnvironmentOnServer>;
    /** The application's volumes when the deployment starts (ADR 0038). */
    volumes?: StoredVolume[];
    /** A backup keeps the application paused (ADR 0038). */
    paused?: boolean;
    /** The databases its configuration refers to (ADR 0038). */
    databases?: ReferencedDatabase[];
    /** One of them deleted before a container gets its connection string. */
    gone?: string;
    /** Answers the request to look for images nothing needs (#217). */
    cleaning?: () => Promise<void>;
  } = {},
) {
  let volumes: StoredVolume[] = [...(options.volumes ?? [])];
  const mark = (ids: readonly string[], detachedAt: Date | null) => {
    volumes = volumes.map((v) => (ids.includes(v.id) ? { ...v, detachedAt } : v));
    return Promise.resolve();
  };
  const unused = () => Promise.reject(new Error('not used by the pipeline'));
  const volumeStore: VolumeStore = {
    ofApplication: () => Promise.resolve(volumes),
    rename: () => Promise.reject(new Error('nothing is restored here')),
    ofOrganization: unused,
    backupsIn: unused,
    owned: unused,
    create: (_application, created) => {
      volumes = [
        ...volumes,
        ...created.map((v) => ({
          ...v,
          usedBytes: null,
          measuredAt: null,
          serverName: nodes.find((node) => node.id === v.nodeId)?.name ?? '',
          serverRemoved: false,
          detachedAt: null,
          removal: null,
          madeAt: null,
        })),
      ];
      return Promise.resolve();
    },
    attach: (ids) => mark(ids, null),
    resize: (id, sizeBytes) => {
      volumes = volumes.map((v) => (v.id === id ? { ...v, sizeBytes } : v));
      return Promise.resolve();
    },
    detach: (ids, at) => mark(ids, at),
    lockOfApplication: () => Promise.resolve(),
    find: unused,
    lock: unused,
    askRemoval: unused,
    removedBy: unused,
    delete: unused,
    made: (ids, at) => {
      volumes = volumes.map((v) => (ids.includes(v.id) ? { ...v, madeAt: at } : v));
      return Promise.resolve();
    },
  };
  /** Addresses given by allocation id (ADR 0034), and whether their server's set names them. */
  const given = new Map<string, { nodeId: string; index: number; host: number }>();
  let named = false;
  /** When the addresses were given: a test moves it back to wait past the deadline. */
  let givenAt = NOW;
  const addresses = {
    subnetFor: (input: { nodeId: string; block: string }) =>
      Promise.resolve({ index: 0, subnet: `${input.block.split('/')[0] ?? ''}/27` }),
    addressFor: (input: { allocationId: string; nodeId: string }) => {
      const host = 2 + given.size;
      given.set(input.allocationId, { nodeId: input.nodeId, index: 0, host });
      return Promise.resolve(`host ${String(host)}`);
    },
  } as unknown as PrivateAddresses;
  /** What commits while the run waits for the deployment's row lock. */
  let beforeRowLock: (() => void) | undefined;
  let deployment: DeploymentRecord = {
    id: '0190f5a8-7b1c-7e2d-8f3a-00000000000d',
    organizationId: ORG,
    applicationId: APP,
    releaseId: '0190f5a8-7b1c-7e2d-8f3a-00000000000f',
    state: 'queued',
    plan: options.plan ?? { build: false, release: false },
    trigger: options.trigger ?? 'manual',
    actorId: null,
    startedAt: NOW,
    finishedAt: null,
    error: null,
  };
  let release: Release = {
    id: deployment.releaseId,
    organizationId: ORG,
    applicationId: APP,
    number: 1,
    // A release is cut from the image its configuration names.
    image: (options.config ?? config).build?.image ?? '',
    imageDigest: null,
    config: options.config ?? config,
    configSha: 'a'.repeat(64),
    commitSha: null,
    createdBy: null,
    createdAt: NOW,
  };
  let allocations: (StoredAllocation & { stopped: boolean })[] = (options.serving ?? []).map(
    (allocation) => ({ ...allocation, stopped: false }),
  );
  const queued = new Map<
    string,
    {
      nodeId: string;
      kind: string | undefined;
      origin: ActionOrigin;
      action: QueuedAction['action'];
      deadline: Date;
    }
  >();
  const outcomes = new Map<string, StepOutcome>();
  /** Store calls that matter for the order of a placement. */
  const calls: string[] = [];
  const events: DomainEvent[] = [];
  const nodes: NodeView[] = options.nodes ?? [
    {
      id: NODE,
      name: 'edge-1',
      status: 'ready',
      lastHeartbeatAt: NOW,
      labels: {},
      facts: READY_FACTS,
    },
  ];

  const replaced: DeploymentRecord = { ...deployment, id: 'd-old', state: 'succeeded' };
  const superseded: { id: string; state: string }[] = [];
  const deployments = {
    byId: () => Promise.resolve(deployment),
    lockState: () => {
      beforeRowLock?.();
      beforeRowLock = undefined;
      return Promise.resolve(deployment.state);
    },
    succeededOf: () => Promise.resolve([replaced]),
    transition: (next: DeploymentRecord, expected: string) => {
      if (next.id === replaced.id) {
        superseded.push({ id: next.id, state: next.state });
        return Promise.resolve(true);
      }
      if (deployment.state !== expected) return Promise.resolve(false);
      deployment = next;
      return Promise.resolve(true);
    },
    restored: (next: DeploymentRecord) => {
      if (!deployment.restoring) return Promise.resolve(false);
      deployment = next;
      return Promise.resolve(true);
    },
  } as unknown as DeploymentStore;
  const pipeline: PipelineStore = {
    application: () =>
      Promise.resolve({
        id: APP,
        organizationId: ORG,
        projectId: ORG,
        environmentId: ORG,
        repository: null,
        name: 'billing-api',
      }),
    // Any other release is the one before: it served another hostname.
    release: (id) =>
      Promise.resolve(
        id === release.id
          ? release
          : {
              ...release,
              id,
              number: 0,
              config: { ...release.config, domains: ['old.acme.example.com'] },
            },
      ),
    allocations: () => Promise.resolve(allocations.filter((a) => !a.stopped)),
    // Like the store: an action that has not ended is there too.
    stepsUnder: () => Promise.resolve(new Map()),
    steps: () =>
      Promise.resolve(
        new Map(
          [...queued.keys()].map((key) => [key, outcomes.get(key) ?? { state: 'queued' as const }]),
        ),
      ),
    place: (_org, _app, releaseId, replicas) => {
      if (allocations.some((a) => a.releaseId === releaseId)) return Promise.resolve(false);
      allocations = [
        ...allocations,
        ...replicas.map((r, i) => ({ ...r, id: `alloc-${String(i)}`, releaseId, stopped: false })),
      ];
      return Promise.resolve(true);
    },
    stop: (_app, releaseIds) => {
      allocations = allocations.map((a) =>
        releaseIds.includes(a.releaseId) ? { ...a, stopped: true } : a,
      );
      return Promise.resolve();
    },
    recordDigest: (_id, digest) => {
      if (release.imageDigest) return Promise.resolve(false);
      release = { ...release, imageDigest: digest };
      return Promise.resolve(true);
    },
    lockPlacement: (organizationId) => {
      calls.push(`lock:${organizationId}`);
      options.whileWaitingForTheLock?.();
      return Promise.resolve();
    },
    nodes: () => {
      calls.push('nodes');
      return Promise.resolve(nodes);
    },
    routedAddresses: (ids) =>
      Promise.resolve(
        new Map(
          ids.flatMap((id) => {
            const address = given.get(id);
            const node = nodes.find((candidate) => candidate.id === address?.nodeId);
            return address && node?.wireguardIp
              ? [[id, { wireguardIp: node.wireguardIp, ...address, named, givenAt }] as const]
              : [];
          }),
        ),
      ),
    zone: () => Promise.resolve('zone' in options ? options.zone : 'prod.shop.internal'),
    environmentNetworks: () => Promise.resolve(new Map(options.environment ?? [])),
    placements: () => Promise.reject(new Error('A deployment places one application.')),
    // Like the store: every placed replica of the organization, from one read.
    load: (_org, replacing) => {
      calls.push('load');
      return Promise.resolve(
        nodeLoads(
          [
            ...allocations.filter((a) => !a.stopped).map((a) => ({ ...a, applicationId: APP })),
            ...(options.neighbours ?? []).map((a) => ({
              ...a,
              applicationId: 'other',
              releaseId: 'other-release',
            })),
          ],
          replacing,
        ),
      );
    },
  };
  const secretStore = {
    values: (_target: unknown, names: readonly string[]) =>
      Promise.resolve(
        names
          .filter((name) => (options.secrets ?? ['DATABASE_URL']).includes(name))
          .map((name) => ({ name, version: 1, value: new Secret('fixture') })),
      ),
  } as unknown as SecretStore;
  const resolver: ImageResolver = {
    resolve: options.resolve ?? (() => Promise.resolve(`ghcr.io/acme/billing@${DIGEST}`)),
  };
  const registries = {
    login:
      options.login ??
      ((organizationId: string, server: string) =>
        Promise.resolve(organizationId === ORG ? options.logins?.[server] : undefined)),
  } as unknown as RegistryCredentialStore;
  const actions: ActionQueue = {
    enqueue: (input) => {
      queued.set(input.idempotencyKey, {
        nodeId: input.nodeId,
        kind: input.action.case,
        origin: input.origin,
        action: input.action,
        deadline: input.deadline,
      });
      return Promise.resolve({ id: input.idempotencyKey, created: true });
    },
  };
  const transaction: DeploymentTransaction = { runTenant: (_org, work) => work() };
  const bus = {
    publish: (batch: DomainEvent[]) => {
      events.push(...batch);
      return Promise.resolve();
    },
  } as unknown as DomainEventBus;
  /** Applications whose dropped domains were offered for release, in order (#302). */
  const released: string[] = [];
  const applications = {
    releaseUnservedDomains: (application: { id: string }) => {
      released.push(application.id);
      return Promise.resolve([...(options.freed ?? [])]);
    },
    claimAutomatic: (_application: unknown, hostnames: readonly string[]) =>
      Promise.resolve({ mine: new Set(hostnames), claimed: [] }),
  } as unknown as ApplicationStore;
  /** When the images nothing needs were asked to go (#217), and the deployment's state by then. */
  const cleanings: { organizationId: string; state: string }[] = [];
  const subject = new DeploymentPipeline(
    deployments,
    pipeline,
    secretStore,
    resolver,
    actions,
    registries,
    transaction,
    bus,
    applications,
    // Image applications only here: nothing is built (git-builds.integration.spec.ts builds).
    {
      read: () => Promise.reject(new Error('no repository')),
      look: () => Promise.reject(new Error('no repository')),
      readForChange: () => Promise.reject(new Error('no repository')),
      writeConfig: () => Promise.reject(new Error('no repository')),
      writtenChange: () => Promise.reject(new Error('no repository')),
      changePullRequest: () => Promise.reject(new Error('no repository')),
      buildAccess: () => Promise.reject(new Error('no repository')),
      revoke: () => Promise.reject(new Error('no repository')),
      showStatus: () => Promise.reject(new Error('no repository')),
      installations: () => Promise.resolve([]),
      locate: () => Promise.reject(new Error('no repository')),
    },
    { issue: () => Promise.reject(new Error('no grant')) } as unknown as RegistryGrants,
    'cp.example.com',
    // Nothing is built here: no build token to take.
    { buildToken: () => Promise.resolve(undefined), clearBuildToken: () => Promise.resolve(false) },
    new WorkloadNetworks(pipeline, addresses, options.pool ?? ''),
    new ApplicationVolumes(volumeStore, bus),
    {
      of: () => Promise.resolve(options.databases ?? []),
      connections: () =>
        options.gone
          ? Promise.reject(databasesMissing([options.gone]))
          : Promise.resolve(
              new Map(
                (options.databases ?? []).map(({ name }) => [
                  'LEDGER_URL',
                  new Secret(`postgresql://app:fixture@${name}:5432/app`),
                ]),
              ),
            ),
    },
    { pausing: () => Promise.resolve(options.paused ?? false) },
    new VolumeRestoring(),
    {
      ask: (organizationId) => {
        cleanings.push({ organizationId, state: deployment.state });
        return options.cleaning?.() ?? Promise.resolve();
      },
    },
    new ApplicationRoutes(applications, bus, 'panel.example.com'),
  );

  /** Agents finish every queued action successfully. */
  const agentsFinish = () => {
    for (const [key, action] of queued)
      if (!outcomes.has(key))
        outcomes.set(key, {
          state: 'succeeded',
          ...(action.kind === 'createContainer' ? { containerId: 'f'.repeat(64) } : {}),
          ...(action.kind === 'healthCheck' ? { healthy: true } : {}),
        });
  };
  return {
    subject,
    calls,
    released,
    cleanings,
    pipelineStore: pipeline,
    events,
    superseded,
    queued,
    outcomes,
    agentsFinish,
    get deployment() {
      return deployment;
    },
    get release() {
      return release;
    },
    get allocations() {
      return allocations;
    },
    get volumes() {
      return volumes;
    },
    whileWaitingForTheRowLock(work: () => void) {
      beforeRowLock = work;
    },
    given,
    /** The servers now hold a private network set that names their /27s. */
    name() {
      named = true;
    },
    /** The addresses were given this long before the runs' clock. */
    givenBefore(ms: number) {
      givenAt = new Date(NOW.getTime() - ms);
    },
    cancel() {
      const { deployment: cancelled } = stop(deployment, 'cancelled', 'Cancelled by a user.', NOW);
      deployment = { ...deployment, ...cancelled };
    },
    /** A server is removed: what it had not finished will never end. */
    removeServer(nodeId: string) {
      allocations = allocations.map((a) =>
        a.nodeId === nodeId ? { ...a, serverRemoved: true } : a,
      );
      for (const [key, action] of queued)
        if (action.nodeId === nodeId && !outcomes.has(key)) outcomes.set(key, { state: 'expired' });
    },
  };
}

describe('DeploymentPipeline', () => {
  describe('the images nothing needs any more (#217)', () => {
    const finish = async (w: ReturnType<typeof world>) => {
      for (
        let round = 0;
        round < 20 && (await w.subject.run(ORG, w.deployment.id, () => NOW)) === 'wait';
        round++
      )
        w.agentsFinish();
    };

    it('are looked for once the deployment has succeeded, and not before', async () => {
      const w = world({});
      await finish(w);
      expect(w.deployment.state).toBe('succeeded');
      expect(w.cleanings).toEqual([{ organizationId: ORG, state: 'succeeded' }]);
    });

    it('never undo a success: a queue that fails is asked again by the next run', async () => {
      let fails = 1;
      const w = world({
        cleaning: () => (fails-- > 0 ? Promise.reject(new Error('queue down')) : Promise.resolve()),
      });
      await expect(finish(w)).rejects.toThrow('queue down');
      expect(w.deployment.state).toBe('succeeded');
      const advanced = w.events.length;
      // The worker wakes a run that failed: it finds the deployment finished, and asks again.
      expect(await w.subject.run(ORG, w.deployment.id, () => NOW)).toBe('done');
      expect(w.cleanings).toHaveLength(2);
      expect(w.events).toHaveLength(advanced);
    });

    it('are not looked for after a deployment that failed or was cancelled', async () => {
      const failed = world({ resolve: () => Promise.reject(new Error('registry down')) });
      await finish(failed);
      expect(failed.deployment.state).toBe('failed');
      const cancelled = world({});
      await cancelled.subject.run(ORG, cancelled.deployment.id, () => NOW);
      cancelled.cancel();
      await finish(cancelled);
      expect([...failed.cleanings, ...cancelled.cleanings]).toEqual([]);
    });
  });

  describe('on a server that serves routed networks (ADR 0034)', () => {
    const POOL = '10.216.0.0/13';
    const routedNode = (unready: string | null): NodeView => ({
      id: NODE,
      name: 'edge-1',
      status: 'ready',
      lastHeartbeatAt: NOW,
      labels: {},
      facts: { ...READY_FACTS, agent_version: '0.1.0' },
      wireguardIp: '10.210.3.1',
      wireguardPublicKey: `${'k'.repeat(43)}=`,
      privateNetworkUnready: unready,
    });
    const network = 'sk-env-0190f5a87b1c7e2d8f3a0000000000aa';
    const withTask = { ...config, release: { command: ['migrate'] } };
    const spec = (action: QueuedAction['action']) =>
      action.case === 'createContainer' || action.case === 'runReleaseTask'
        ? action.value.spec
        : undefined;

    it('gives each replica an address in its /27, and creates the network once its set names it', async () => {
      const w = world({
        pool: POOL,
        nodes: [routedNode('')],
        config: withTask,
        plan: { build: false, release: true },
      });
      for (let round = 0; round < 5; round++) {
        await w.subject.run(ORG, w.deployment.id, () => NOW);
        w.agentsFinish();
      }
      // Placed with its address, it waits: the server holds no set that names its network yet.
      expect([...w.given.values()]).toEqual([{ nodeId: NODE, index: 0, host: 2 }]);
      expect(w.queued.size).toBe(0);
      expect(w.deployment.state).toBe('releasing');
      w.name();
      for (
        let round = 0;
        round < 10 && (await w.subject.run(ORG, w.deployment.id, () => NOW)) === 'wait';
        round++
      )
        w.agentsFinish();
      expect(w.deployment.state).toBe('succeeded');
      const ensure = [...w.queued.values()].find((a) => a.kind === 'ensureNetwork')?.action;
      expect(ensure?.case === 'ensureNetwork' && ensure.value).toMatchObject({
        name: `${network}-routed`,
        subnet: '10.216.8.0/27',
      });
      // The task takes the replica's address first, then the replica: never both at once.
      const containers = [...w.queued.values()].flatMap((a) => spec(a.action) ?? []);
      expect(containers.map((c) => [c.network, c.ipv4Address, c.dnsSearch])).toEqual([
        [`${network}-routed`, '10.216.8.2', 'prod.shop.internal'],
        [`${network}-routed`, '10.216.8.2', 'prod.shop.internal'],
      ]);
    });

    it('creates no replica on its routed network before its set names it, without a release task too', async () => {
      const w = world({ pool: POOL, nodes: [routedNode('')] });
      for (let round = 0; round < 5; round++) {
        await w.subject.run(ORG, w.deployment.id, () => NOW);
        w.agentsFinish();
      }
      expect(w.deployment.state).toBe('starting');
      expect(w.queued.size).toBe(0);
      w.name();
      await w.subject.run(ORG, w.deployment.id, () => NOW);
      // The network comes first, as for any replica.
      expect([...w.queued.values()].map((a) => a.kind)).toEqual(['ensureNetwork']);
    });

    it('fails a deployment whose server did not apply the set that names its network within 10 minutes', async () => {
      for (const withTask of [true, false]) {
        const w = world({
          pool: POOL,
          nodes: [routedNode('')],
          ...(withTask
            ? {
                config: { ...config, release: { command: ['migrate'] } },
                plan: { build: false, release: true },
              }
            : {}),
        });
        w.givenBefore(10 * 60_000 + 1);
        for (let round = 0; round < 6; round++) {
          await w.subject.run(ORG, w.deployment.id, () => NOW);
          w.agentsFinish();
        }
        expect(w.deployment.state).toBe('failed');
        expect(w.deployment.error).toContain('did not apply the private network set');
        expect(w.queued.size).toBe(0);
      }
    });

    it('gives addresses only on the servers that serve routed networks, beside plain ones', async () => {
      const plain: NodeView = {
        ...routedNode("the private network's firewall is not set"),
        id: '0190f5a8-7b1c-7e2d-8f3a-00000000000b',
        name: 'edge-2',
        wireguardIp: '10.210.3.2',
      };
      const w = world({
        pool: POOL,
        nodes: [routedNode(''), plain],
        config: { ...config, scale: { replicas: 2 } },
      });
      w.name();
      for (
        let round = 0;
        round < 10 && (await w.subject.run(ORG, w.deployment.id, () => NOW)) === 'wait';
        round++
      )
        w.agentsFinish();
      expect(w.deployment.state).toBe('succeeded');
      expect([...w.given.values()].map((address) => address.nodeId)).toEqual([NODE]);
      const containers = [...w.queued.values()].flatMap((a) =>
        a.action.case === 'createContainer' ? [[a.nodeId, a.action.value.spec?.ipv4Address]] : [],
      );
      expect(containers.sort()).toEqual(
        [
          [NODE, '10.216.8.2'],
          [plain.id, ''],
        ].sort(),
      );
    });

    const settle = async (w: ReturnType<typeof world>) => {
      w.name();
      for (
        let round = 0;
        round < 10 && (await w.subject.run(ORG, w.deployment.id, () => NOW)) === 'wait';
        round++
      )
        w.agentsFinish();
    };
    const second: NodeView = {
      ...routedNode(''),
      id: '0190f5a8-7b1c-7e2d-8f3a-00000000000b',
      name: 'edge-2',
      wireguardIp: '10.210.3.2',
    };

    it('keeps the plain network on a server where another application of the environment runs on it', async () => {
      const w = world({
        pool: POOL,
        nodes: [routedNode('')],
        environment: new Map([[NODE, { plainNeighbour: true, subnetLeft: true }]]),
      });
      await settle(w);
      expect(w.deployment.state).toBe('succeeded');
      expect(w.given.size).toBe(0);
      const containers = [...w.queued.values()].flatMap((a) => spec(a.action) ?? []);
      expect(containers.map((c) => [c.network, c.ipv4Address])).toEqual([[network, '']]);
    });

    it('places replicas where the environment has addresses left, counting those it holds', async () => {
      const w = world({
        pool: POOL,
        nodes: [routedNode(''), second],
        config: { ...config, scale: { replicas: 2 } },
        // edge-1 ranks first, but its /27 has one address left, held back by nothing else.
        environment: new Map([
          [NODE, { subnet: { index: 0, usedHosts: 28 }, plainNeighbour: false, subnetLeft: true }],
        ]),
      });
      await settle(w);
      expect(w.deployment.state).toBe('succeeded');
      expect([...w.given.values()].map((address) => address.nodeId).sort()).toEqual(
        [NODE, second.id].sort(),
      );
    });

    it('fails a placement that finds no address left, and says why', async () => {
      const w = world({
        pool: POOL,
        nodes: [routedNode('')],
        config: { ...config, scale: { replicas: 2 } },
        environment: new Map([
          [NODE, { subnet: { index: 0, usedHosts: 28 }, plainNeighbour: false, subnetLeft: true }],
        ]),
      });
      await settle(w);
      expect(w.deployment.state).toBe('failed');
      expect(w.deployment.error).toContain('No node can run replica 2 of 2');
      expect(w.deployment.error).toContain(
        'edge-1: no private address is left there for this environment',
      );
      expect(w.given.size).toBe(0);
    });

    it('takes no replica on a server that cannot serve the routed network the environment runs on there', async () => {
      const w = world({
        pool: POOL,
        nodes: [routedNode("the private network's firewall is not set"), second],
        environment: new Map([
          [NODE, { subnet: { index: 0, usedHosts: 3 }, plainNeighbour: false, subnetLeft: true }],
        ]),
      });
      await settle(w);
      expect(w.deployment.state).toBe('succeeded');
      expect([...w.given.values()].map((address) => address.nodeId)).toEqual([second.id]);
      const alone = world({
        pool: POOL,
        nodes: [routedNode("the private network's firewall is not set")],
        environment: new Map([
          [NODE, { subnet: { index: 0, usedHosts: 3 }, plainNeighbour: false, subnetLeft: true }],
        ]),
      });
      await settle(alone);
      expect(alone.deployment.state).toBe('failed');
      expect(alone.deployment.error).toContain(
        'edge-1: the environment runs there on its routed network, which the server cannot serve now',
      );
    });

    it('keeps the plain network on a server that cannot serve routed networks yet, with the pool off, or for a zone the agent would refuse', async () => {
      for (const w of [
        world({ pool: POOL, nodes: [routedNode('the agent lacks CAP_NET_BIND_SERVICE')] }),
        world({ pool: POOL, nodes: [routedNode(null)] }),
        world({ nodes: [routedNode('')] }),
        world({ pool: POOL, nodes: [routedNode('')], zone: undefined }),
        // What it reported may predate its agent or its key: it takes no set, so no routed network.
        world({
          pool: POOL,
          nodes: [{ ...routedNode(''), facts: { ...READY_FACTS, agent_version: '0.1.0-beta.2' } }],
        }),
        world({ pool: POOL, nodes: [{ ...routedNode(''), wireguardPublicKey: null }] }),
      ]) {
        for (
          let round = 0;
          round < 10 && (await w.subject.run(ORG, w.deployment.id, () => NOW)) === 'wait';
          round++
        )
          w.agentsFinish();
        expect(w.deployment.state).toBe('succeeded');
        expect(w.given.size).toBe(0);
        const containers = [...w.queued.values()].flatMap((a) => spec(a.action) ?? []);
        expect(containers.map((c) => [c.network, c.ipv4Address, c.dnsSearch])).toEqual([
          [network, '', ''],
        ]);
      }
    });
  });

  it('drives a deployment to success through agent actions, auditing each transition', async () => {
    const w = world();
    for (
      let round = 0;
      round < 10 && (await w.subject.run(ORG, w.deployment.id, () => NOW)) === 'wait';
      round++
    )
      w.agentsFinish();
    expect(w.deployment.state).toBe('succeeded');
    expect(w.release.imageDigest).toBe(DIGEST);
    expect([...w.queued.values()].map((a) => a.kind)).toEqual([
      'ensureNetwork',
      'pullImage',
      'createContainer',
      'startContainer',
      'healthCheck',
      'upsertRoute',
    ]);
    // Every action names its deployment, for the application's action history (#263).
    expect(
      [...w.queued.values()].every(
        (a) => a.origin?.applicationId === APP && a.origin.deploymentId === w.deployment.id,
      ),
    ).toBe(true);
    expect(w.events.map((e) => [e.type, e.payload['to'] ?? ''])).toEqual([
      ['release.image_resolved', ''],
      ['deployment.advanced', 'scheduling'],
      ['deployment.placed', ''],
      ['deployment.advanced', 'starting'],
      ['deployment.advanced', 'health_checking'],
      ['deployment.advanced', 'switching'],
      ['deployment.advanced', 'draining'],
      ['deployment.advanced', 'succeeded'],
    ]);
    expect(
      w.events.every((e) => e.actor.kind === 'system' && !JSON.stringify(e).includes('fixture')),
    ).toBe(true);
    // Once the replaced replicas are stopped, the domains they alone served are free (#302).
    expect(new Set(w.released)).toEqual(new Set([APP]));
    // Woken again once finished (an action of it ended), it checks again.
    const before = w.released.length;
    expect(await w.subject.run(ORG, w.deployment.id, () => NOW)).toBe('done');
    expect(w.released).toHaveLength(before + 1);
  });

  it('queues no action once a cancellation committed before it held the deployment (#302)', async () => {
    const w = world();
    // Image resolved, placed: the next decision queues the first steps.
    while ((await w.subject.run(ORG, w.deployment.id, () => NOW)) !== 'wait');
    const before = w.queued.size;
    w.agentsFinish();
    w.whileWaitingForTheRowLock(() => {
      w.cancel();
    });
    await w.subject.run(ORG, w.deployment.id, () => NOW);
    // Loaded as running, the run found it cancelled once it held the row: it queued nothing and
    // planned again from the cancelled state.
    expect(w.deployment.state).toBe('cancelled');
    expect(w.queued.size).toBe(before);
  });

  it('audits each domain it frees, as the system (#302)', async () => {
    const w = world({ freed: ['old.acme.example.com'] });
    for (
      let round = 0;
      round < 10 && (await w.subject.run(ORG, w.deployment.id, () => NOW)) === 'wait';
      round++
    )
      w.agentsFinish();
    const released = w.events.filter((e) => e.type === 'domain.released');
    expect(released.length).toBeGreaterThan(0);
    expect(released[0]).toMatchObject({
      actor: { kind: 'system' },
      target: { type: 'application', id: APP },
      payload: { applicationId: APP, hostname: 'old.acme.example.com' },
    });
  });

  it('supersedes the replaced deployment when a rollback succeeds', async () => {
    const w = world({ trigger: 'rollback' });
    for (
      let round = 0;
      round < 10 && (await w.subject.run(ORG, w.deployment.id, () => NOW)) === 'wait';
      round++
    )
      w.agentsFinish();
    expect(w.deployment.state).toBe('succeeded');
    expect(w.superseded).toEqual([{ id: 'd-old', state: 'rolled_back' }]);
    expect(w.events.at(-1)).toMatchObject({
      type: 'deployment.rolled_back',
      target: { id: 'd-old' },
    });
  });

  it('supersedes nothing after an ordinary deployment', async () => {
    const w = world();
    for (
      let round = 0;
      round < 10 && (await w.subject.run(ORG, w.deployment.id, () => NOW)) === 'wait';
      round++
    )
      w.agentsFinish();
    expect(w.superseded).toEqual([]);
  });

  it('fails with an operator explanation when no node can take a replica', async () => {
    const w = world({ nodes: [] });
    expect(await w.subject.run(ORG, w.deployment.id, () => NOW)).toBe('done');
    expect(w.deployment).toMatchObject({
      state: 'failed',
      error:
        'No node can run replica 1 of 1 (no server runs applications; add one on the Servers page).',
    });
    expect(w.events.at(-1)).toMatchObject({
      type: 'deployment.failed',
      payload: { routing: 'untouched' },
    });
  });

  it('says the same when the only node is a control plane machine (ADR 0028)', async () => {
    const w = world({
      nodes: [
        {
          id: NODE,
          name: 'cp',
          status: 'ready',
          lastHeartbeatAt: NOW,
          labels: {},
          facts: { ...READY_FACTS, role: 'control-plane-only' },
        },
      ],
    });
    expect(await w.subject.run(ORG, w.deployment.id, () => NOW)).toBe('done');
    expect(w.deployment).toMatchObject({
      state: 'failed',
      error:
        'No node can run replica 1 of 1 (no server runs applications; add one on the Servers page).',
    });
  });

  it('keeps a replica off a node whose free disk cannot hold its budget (ADR 0022)', async () => {
    const node = (disk: number) => ({
      id: NODE,
      name: 'edge-1',
      status: 'ready',
      lastHeartbeatAt: NOW,
      labels: {},
      // The default budget is 1 GiB, and 2 GiB stay free beside it.
      facts: { ...READY_FACTS, disk_free_bytes: disk },
    });
    const short = world({ nodes: [node(3 * 2 ** 30 - 1)] });
    expect(await short.subject.run(ORG, short.deployment.id, () => NOW)).toBe('done');
    expect(short.deployment).toMatchObject({
      state: 'failed',
      error:
        'No node can run replica 1 of 1 (edge-1: not enough free disk space, beside what its volumes may still take).',
    });
    const enough = world({ nodes: [node(3 * 2 ** 30)] });
    await enough.subject.run(ORG, enough.deployment.id, () => NOW);
    expect(enough.deployment.state).not.toBe('failed');
  });

  it('gives an application without resources the default limits, reserved and enforced', async () => {
    const w = world();
    await w.subject.run(ORG, w.deployment.id, () => NOW);
    // The allocation reserves what the container will be limited to (#301).
    expect(w.allocations).toMatchObject([{ nodeId: NODE, ...DEFAULT_LIMITS }]);
  });

  describe('on a node the serving release fills', () => {
    const oneCore: NodeView = {
      id: NODE,
      name: 'edge-1',
      status: 'ready',
      lastHeartbeatAt: NOW,
      labels: {},
      facts: { architecture: 'amd64', cpu_count: 1, memory_bytes: 2 ** 29 },
    };
    const serving: StoredAllocation = {
      id: 'alloc-serving',
      releaseId: '0190f5a8-7b1c-7e2d-8f3a-00000000000e',
      index: 0,
      nodeId: NODE,
      container: 'sk-billing-api-0123456789ab-r0-0',
      port: 3000,
      route: { hosts: config.domains ?? [], tls: 'auto' },
      ...DEFAULT_LIMITS,
    };

    it('deploys the next release in the room of the one it replaces', async () => {
      const w = world({ nodes: [oneCore], serving: [serving] });
      for (
        let round = 0;
        round < 10 && (await w.subject.run(ORG, w.deployment.id, () => NOW)) === 'wait';
        round++
      )
        w.agentsFinish();
      expect(w.deployment).toMatchObject({ state: 'succeeded', error: null });
      // Only the new release keeps a reservation: the node is exactly full again.
      expect(w.allocations.filter((a) => !a.stopped)).toMatchObject([
        { releaseId: w.deployment.releaseId, ...DEFAULT_LIMITS },
      ]);
    });

    it('refuses it before anything starts on the machine that hosts the control plane (ADR 0021)', async () => {
      // 1 GiB kept for the control plane, and 512 MiB left: the old and the new release need both.
      const shared: NodeView = {
        ...oneCore,
        facts: {
          architecture: 'amd64',
          cpu_count: 2,
          memory_bytes: 2 ** 30 + 2 ** 29,
          reserved_cpu_millis: 1000,
          reserved_memory_bytes: 2 ** 30,
        },
      };
      const w = world({ nodes: [shared], serving: [serving] });
      expect(await w.subject.run(ORG, w.deployment.id, () => NOW)).toBe('done');
      expect(w.deployment).toMatchObject({
        state: 'failed',
        error:
          'No node can run replica 1 of 1 (edge-1: the old and the new release do not fit together beside the control plane reservation; lower the limits or place the application on another server).',
      });
      expect(w.allocations.filter((a) => a.releaseId === w.deployment.releaseId)).toEqual([]);
    });

    it('explains a surge refusal of a later replica, beside the replicas placed before it', async () => {
      // 1 GiB left: the old release and one new replica fill it, a second does not fit.
      const shared: NodeView = {
        ...oneCore,
        facts: {
          architecture: 'amd64',
          cpu_count: 3,
          memory_bytes: 2 ** 31,
          reserved_cpu_millis: 1000,
          reserved_memory_bytes: 2 ** 30,
        },
      };
      const w = world({
        nodes: [shared],
        serving: [serving],
        config: { ...config, scale: { replicas: 2 } },
      });
      expect(await w.subject.run(ORG, w.deployment.id, () => NOW)).toBe('done');
      expect(w.deployment.error).toBe(
        'No node can run replica 2 of 2 (edge-1: the old and the new release do not fit together beside the control plane reservation; lower the limits or place the application on another server).',
      );
    });

    it('still refuses a release when another application holds the room', async () => {
      const w = world({ nodes: [oneCore], neighbours: [{ nodeId: NODE, ...DEFAULT_LIMITS }] });
      await w.subject.run(ORG, w.deployment.id, () => NOW);
      expect(w.deployment).toMatchObject({
        state: 'failed',
        error:
          'No node can run replica 1 of 1 (edge-1: not enough free memory: a replica reserves 512 MiB and 0 MiB is left; lower resources.memory or place the application on another server).',
      });
      expect(w.allocations).toEqual([]);
    });

    it('says that a replica reserves a quarter of its CPU limit, and how much is left (ADR 0041)', async () => {
      const roomy = { ...oneCore, facts: { ...oneCore.facts, memory_bytes: 2 ** 33 } };
      const beside = async (cpuMillis: number) => {
        const w = world({
          nodes: [roomy],
          neighbours: [{ nodeId: NODE, cpuMillis, memoryBytes: 2 ** 29 }],
        });
        await w.subject.run(ORG, w.deployment.id, () => NOW);
        return w.deployment.error;
      };
      expect(await beside(3000)).toBeNull();
      expect(await beside(3500)).toBe(
        'No node can run replica 1 of 1 (edge-1: not enough free CPU: a replica reserves 0.25 CPU, a quarter of its limit, and 0.125 CPU is left; lower resources.cpu or place the application on another server).',
      );
      // Rounded apart, like memory.
      expect(await beside(3001)).toContain('and 0.249 CPU is left;');
    });

    it('says that a limit is above the CPU of the server, however free it is', async () => {
      const w = world({
        nodes: [{ ...oneCore, facts: { ...oneCore.facts, memory_bytes: 2 ** 33 } }],
        config: { ...config, resources: { cpu: '1500m' } },
      });
      await w.subject.run(ORG, w.deployment.id, () => NOW);
      expect(w.deployment.error).toBe(
        "No node can run replica 1 of 1 (edge-1: a replica's limit of 1.5 CPU is above the 1 CPU it has for applications; lower resources.cpu or place the application on another server).",
      );
    });

    it('says how much is left beside the replicas placed before the one that does not fit', async () => {
      const w = world({
        nodes: [{ ...oneCore, facts: { ...oneCore.facts, memory_bytes: 700 * 2 ** 20 } }],
        config: { ...config, resources: { cpu: '100m', memory: '256Mi' }, scale: { replicas: 3 } },
      });
      await w.subject.run(ORG, w.deployment.id, () => NOW);
      expect(w.deployment.error).toBe(
        'No node can run replica 3 of 3 (edge-1: not enough free memory: a replica reserves 256 MiB and 188 MiB is left; lower resources.memory or place the application on another server).',
      );
    });

    it('never shows the amount asked and the amount left as the same number', async () => {
      const w = world({
        nodes: [{ ...oneCore, facts: { ...oneCore.facts, memory_bytes: 244 * 2 ** 20 } }],
        config: { ...config, resources: { memory: '256M' } },
      });
      await w.subject.run(ORG, w.deployment.id, () => NOW);
      expect(w.deployment.error).toContain('a replica reserves 245 MiB and 244 MiB is left;');
    });

    it('says when a node has nothing for applications, unreported or all reserved', async () => {
      const { cpu_count: _, ...unreported } = oneCore.facts;
      for (const facts of [unreported, { ...oneCore.facts, reserved_cpu_millis: 2000 }]) {
        const w = world({ nodes: [{ ...oneCore, facts }] });
        await w.subject.run(ORG, w.deployment.id, () => NOW);
        expect(w.deployment.error).toBe(
          'No node can run replica 1 of 1 (edge-1: it has no CPU for applications: its agent reported none, or the control plane keeps all of it).',
        );
      }
    });
  });

  it('takes the placement lock of the organization before it reads nodes and load', async () => {
    const w = world();
    await w.subject.run(ORG, w.deployment.id, () => NOW);
    expect(w.allocations).toHaveLength(1);
    // Read first and lock second would let two deployments count the same room (#315).
    expect(w.calls).toEqual([`lock:${ORG}`, 'nodes', 'load']);
  });

  it('judges node liveness at the time it holds the lock, not at the time it asked for it', async () => {
    // The node answered 5 seconds before the run started. While the placement waits for the
    // lock, a minute passes without a heartbeat: the node is no longer ready.
    let now = NOW;
    const w = world({
      nodes: [
        {
          id: NODE,
          name: 'edge-1',
          status: 'ready',
          lastHeartbeatAt: new Date(NOW.getTime() - 5_000),
          labels: {},
          facts: READY_FACTS,
        },
      ],
      whileWaitingForTheLock: () => {
        now = new Date(NOW.getTime() + 60_000);
      },
    });
    expect(await w.subject.run(ORG, w.deployment.id, () => now)).toBe('done');
    expect(w.deployment).toMatchObject({
      state: 'failed',
      error: 'No node can run replica 1 of 1 (edge-1: not_ready).',
    });
    expect(w.allocations).toEqual([]);
  });

  describe('a server that is quiet for a moment', () => {
    const heard = (secondsAgo: number): NodeView => ({
      id: NODE,
      name: 'edge-1',
      status: 'ready',
      lastHeartbeatAt: new Date(NOW.getTime() - secondsAgo * 1000),
      labels: {},
      facts: READY_FACTS,
    });

    it('is waited for, and judged down after a minute', async () => {
      const w = world({ nodes: [heard(20)] });
      expect(await w.subject.run(ORG, w.deployment.id, () => NOW)).toBe('wait');
      expect(w.deployment).toMatchObject({ state: 'scheduling', error: null });
      expect(w.allocations).toEqual([]);
      const later = new Date(NOW.getTime() + 40_000);
      expect(await w.subject.run(ORG, w.deployment.id, () => later)).toBe('done');
      expect(w.deployment).toMatchObject({
        state: 'failed',
        error: 'No node can run replica 1 of 1 (edge-1: not_ready).',
      });
    });

    it('is not judged down by a control plane that has just started', async () => {
      // It was stopped for ten minutes: no agent could reach it meanwhile.
      const w = world({ nodes: [heard(600)] });
      const after = (seconds: number) => () => new Date(NOW.getTime() + seconds * 1000);
      w.subject.listening(NOW);
      expect(await w.subject.run(ORG, w.deployment.id, after(2))).toBe('wait');
      expect(await w.subject.run(ORG, w.deployment.id, after(59))).toBe('wait');
      expect(w.deployment).toMatchObject({ state: 'scheduling' });
      expect(await w.subject.run(ORG, w.deployment.id, after(60))).toBe('done');
      expect(w.deployment).toMatchObject({ state: 'failed' });
    });
  });

  describe('a release that cannot be planned (#314)', () => {
    it('fails the deployment when a value cannot be read, instead of throwing', async () => {
      // Sixteen digits pass the schema and overflow the planner.
      const w = world({ config: { ...config, resources: { cpu: '9999999999999999' } } });
      expect(await w.subject.run(ORG, w.deployment.id, () => NOW)).toBe('done');
      expect(w.deployment).toMatchObject({ state: 'failed', error: 'The cpu value is invalid.' });
      expect(w.events.at(-1)).toMatchObject({
        type: 'deployment.failed',
        payload: { routing: 'untouched' },
      });
      expect(w.allocations).toEqual([]);
      // Nothing is left to retry: the next run finds a finished deployment.
      expect(await w.subject.run(ORG, w.deployment.id, () => NOW)).toBe('done');
    });

    it('fails and cleans up when the value is only read after the replicas started', async () => {
      const w = world({
        config: {
          ...config,
          run: {
            port: 3000,
            healthcheck: { path: '/health', interval: `${'9'.repeat(29)}h` },
          },
        },
      });
      let outcome = 'wait';
      for (let round = 0; round < 10 && outcome === 'wait'; round++) {
        outcome = await w.subject.run(ORG, w.deployment.id, () => NOW);
        w.agentsFinish();
      }
      expect(outcome).toBe('done');
      expect(w.deployment).toMatchObject({
        state: 'failed',
        error: 'The duration value is invalid.',
      });
      // The replica that was created never served: it is removed and its reservation freed.
      expect([...w.queued.values()].map((a) => a.kind)).toContain('removeContainer');
      expect(w.allocations.every((a) => a.stopped)).toBe(true);
    });

    it('still throws what is not about the release, so that the run is retried', async () => {
      const w = world();
      const broken = new Error('connection lost');
      (w.pipelineStore as { nodes: unknown }).nodes = () => Promise.reject(broken);
      await expect(w.subject.run(ORG, w.deployment.id, () => NOW)).rejects.toBe(broken);
      expect(w.deployment.state).not.toBe('failed');
    });
  });

  describe('a node without capacity facts (#314)', () => {
    const silent: NodeView = {
      id: '0190f5a8-7b1c-7e2d-8f3a-00000000000b',
      name: 'edge-0',
      status: 'ready',
      lastHeartbeatAt: NOW,
      labels: {},
      facts: {},
    };
    const ready: NodeView = { ...silent, id: NODE, name: 'edge-1', facts: READY_FACTS };

    it('does not stop a deployment that fits on another node', async () => {
      const w = world({ nodes: [silent, ready] });
      await w.subject.run(ORG, w.deployment.id, () => NOW);
      expect(w.deployment.state).toBe('starting');
      expect(w.allocations).toMatchObject([{ nodeId: NODE }]);
    });

    it('is named in the reason when it is the only node', async () => {
      const w = world({ nodes: [silent] });
      expect(await w.subject.run(ORG, w.deployment.id, () => NOW)).toBe('done');
      expect(w.deployment).toMatchObject({
        state: 'failed',
        error: 'No node can run replica 1 of 1 (edge-0: architecture).',
      });
    });
  });

  describe('stopping an application (#256)', () => {
    const replica = (index: number, nodeId: string): StoredAllocation => ({
      id: `alloc-serving-${String(index)}`,
      // The stop names the release that runs: its replicas are the ones to remove.
      releaseId: '0190f5a8-7b1c-7e2d-8f3a-00000000000f',
      index,
      nodeId,
      container: `sk-billing-api-0123456789ab-r1-${String(index)}`,
      port: 3000,
      route: { hosts: config.domains ?? [], tls: 'auto' },
      ...DEFAULT_LIMITS,
    });

    it('removes routes and replicas, frees their reservation and asks no registry', async () => {
      const w = world({
        plan: { build: false, release: false, stop: true },
        serving: [replica(0, NODE)],
        resolve: () => Promise.reject(new Error('a stop must not ask the registry')),
      });
      let outcome = 'wait';
      for (let round = 0; round < 10 && outcome === 'wait'; round++) {
        outcome = await w.subject.run(ORG, w.deployment.id, () => NOW);
        w.agentsFinish();
      }
      expect(w.deployment).toMatchObject({ state: 'succeeded', error: null });
      expect([...w.queued.values()].map((a) => a.kind)).toEqual([
        'removeRoute',
        'stopContainer',
        'removeContainer',
      ]);
      // Nothing is placed, and what was placed no longer reserves anything.
      expect(w.calls).toEqual([]);
      expect(w.allocations).toMatchObject([{ id: 'alloc-serving-0', stopped: true }]);
      expect(w.events.map((e) => [e.type, e.payload['to'] ?? ''])).toEqual([
        ['deployment.advanced', 'draining'],
        ['deployment.advanced', 'succeeded'],
      ]);
      expect(w.superseded).toEqual([]);
      // The route is gone: the domains the configuration dropped are free (#302).
      expect(new Set(w.released)).toEqual(new Set([APP]));
    });

    it('fails when an agent cannot stop a replica, and keeps the reservation', async () => {
      const w = world({
        plan: { build: false, release: false, stop: true },
        serving: [replica(0, NODE)],
      });
      await w.subject.run(ORG, w.deployment.id, () => NOW);
      for (const key of w.queued.keys())
        if (key.includes(':stop:')) w.outcomes.set(key, { state: 'failed' });
      w.agentsFinish();
      expect(await w.subject.run(ORG, w.deployment.id, () => NOW)).toBe('done');
      expect(w.deployment.state).toBe('failed');
      // The replica may still run: it keeps its room until a later stop succeeds.
      expect(w.allocations).toMatchObject([{ id: 'alloc-serving-0', stopped: false }]);
      // And its domains stay reserved, since its route may still serve them.
      expect(w.released).toEqual([]);
    });
  });

  describe('images of a private registry (#325, ADR 0019)', () => {
    const login = (server: string): RegistryLogin => ({
      server,
      username: 'deploy-bot',
      password: new Secret('sk_test_fake_registry_password'),
    });
    /** Runs until the image is pulled, and returns what the agent was sent for it. */
    const pulled = async (w: ReturnType<typeof world>) => {
      for (let round = 0; round < 10; round++) {
        await w.subject.run(ORG, w.deployment.id, () => NOW);
        w.agentsFinish();
        const pull = [...w.queued.values()].find((a) => a.kind === 'pullImage');
        if (pull) return pull;
      }
      throw new Error('no image was pulled');
    };
    const credentialsOf = (pull: Awaited<ReturnType<typeof pulled>>) =>
      pull.action.case === 'pullImage' ? pull.action.value.registryCredentials : undefined;

    it('asks the registry and the agent with the credentials stored for that registry', async () => {
      const asked: (RegistryLogin | undefined)[] = [];
      const w = world({
        logins: { 'ghcr.io': login('ghcr.io') },
        resolve: (_reference, used) => {
          asked.push(used);
          return Promise.resolve(`ghcr.io/acme/billing@${DIGEST}`);
        },
      });
      const pull = await pulled(w);
      expect(asked).toEqual([login('ghcr.io')]);
      const credentials = credentialsOf(pull);
      expect(credentials).toMatchObject({
        server: 'ghcr.io',
        username: 'deploy-bot',
        password: 'sk_test_fake_registry_password',
      });
      // The agent refuses credentials that outlive the action that carries them.
      expect(pull.deadline).toEqual(new Date('2026-11-05T13:00:00Z'));
      expect(Number(credentials?.expiresAt?.seconds)).toBe(pull.deadline.getTime() / 1000);
    });

    it('sends nothing to a registry the organization stored no credentials for', async () => {
      const asked: (RegistryLogin | undefined)[] = [];
      const w = world({
        logins: { 'registry.example.com': login('registry.example.com') },
        resolve: (_reference, used) => {
          asked.push(used);
          return Promise.resolve(`ghcr.io/acme/billing@${DIGEST}`);
        },
      });
      const pull = await pulled(w);
      expect(asked).toEqual([undefined]);
      expect(credentialsOf(pull)).toBeUndefined();
    });

    it('reads Docker Hub credentials for an image written without a registry', async () => {
      const servers: string[] = [];
      const w = world({
        config: { ...config, build: { type: 'image', image: 'acme/billing:1.4.2' } },
        login: (_organizationId, server) => {
          servers.push(server);
          return Promise.resolve(login(server));
        },
        resolve: () => Promise.resolve(`acme/billing@${DIGEST}`),
      });
      const pull = await pulled(w);
      expect(new Set(servers)).toEqual(new Set(['docker.io']));
      expect(credentialsOf(pull)).toMatchObject({ server: 'docker.io', username: 'deploy-bot' });
    });

    it('waits for the port of a route as the agent of its server can (ADR 0039)', async () => {
      const checked = async (agentVersion: string, run: ShipkeepConfig['run']) => {
        const w = world({
          config: { ...config, ...(run ? { run } : {}) },
          nodes: [
            {
              id: NODE,
              name: 'edge-1',
              status: 'ready',
              lastHeartbeatAt: NOW,
              labels: {},
              facts: { ...READY_FACTS, agent_version: agentVersion },
            },
          ],
        });
        for (let round = 0; round < 12; round++) {
          await w.subject.run(ORG, w.deployment.id, () => NOW);
          const action = [...w.queued.values()].find(({ kind }) => kind === 'healthCheck');
          if (action?.action.case === 'healthCheck') return action.action.value.spec;
          w.agentsFinish();
        }
        throw new Error('No health check was asked.');
      };
      const port = { case: 'tcpPort', value: 3000 };
      expect(await checked('0.1.0', { port: 3000 })).toMatchObject({
        probe: port,
        interval: { seconds: 1n },
        unhealthyThreshold: 0,
      });
      expect(await checked('0.1.0-beta.7', { port: 3000 })).toMatchObject({
        probe: port,
        interval: { seconds: 12n },
        unhealthyThreshold: 10,
      });
      // The check of a path is the same for both.
      expect(
        await checked('0.1.0-beta.7', { port: 3000, healthcheck: { path: '/health' } }),
      ).toMatchObject({
        probe: { case: 'httpPath', value: '/health' },
        interval: { seconds: 5n },
        unhealthyThreshold: 0,
      });
    });

    describe('on a server whose agent predates the Docker Hub rule', () => {
      const node = (agentVersion: string): NodeView => ({
        id: NODE,
        name: 'edge-1',
        status: 'ready',
        lastHeartbeatAt: NOW,
        labels: {},
        facts: { ...READY_FACTS, agent_version: agentVersion },
      });
      const hub = { ...config, build: { type: 'image' as const, image: 'acme/billing:1.4.2' } };

      it('pulls a Docker Hub image without the stored credentials, as before they existed', async () => {
        for (const version of ['0.1.0-alpha.1', '0.1.0-alpha.2']) {
          const w = world({
            nodes: [node(version)],
            config: hub,
            logins: { 'docker.io': login('docker.io') },
            resolve: () => Promise.resolve(`acme/billing@${DIGEST}`),
          });
          expect(credentialsOf(await pulled(w)), version).toBeUndefined();
        }
      });

      it('still sends them to a current agent, and for a registry named by a host', async () => {
        const current = world({
          nodes: [node('0.1.0-alpha.3')],
          config: hub,
          logins: { 'docker.io': login('docker.io') },
          resolve: () => Promise.resolve(`acme/billing@${DIGEST}`),
        });
        expect(credentialsOf(await pulled(current))).toMatchObject({ server: 'docker.io' });
        const named = world({
          nodes: [node('0.1.0-alpha.2')],
          logins: { 'ghcr.io': login('ghcr.io') },
        });
        expect(credentialsOf(await pulled(named))).toMatchObject({ server: 'ghcr.io' });
      });
    });

    it('fails with a reason when the stored credentials cannot be read', async () => {
      const w = world({
        login: () =>
          Promise.reject(
            new ConflictError(
              'registry_credentials_unreadable',
              'The stored credentials for ghcr.io cannot be read; store them again.',
            ),
          ),
        resolve: () => Promise.reject(new Error('the registry must not be asked')),
      });
      expect(await w.subject.run(ORG, w.deployment.id, () => NOW)).toBe('done');
      expect(w.deployment).toMatchObject({
        state: 'failed',
        error: 'The stored credentials for ghcr.io cannot be read; store them again.',
      });
      expect(w.queued.size).toBe(0);
    });

    it('fails with the same reason when they become unreadable before the pull', async () => {
      let reads = 0;
      const w = world({
        login: () =>
          ++reads === 1
            ? Promise.resolve(login('ghcr.io'))
            : Promise.reject(
                new ConflictError(
                  'registry_credentials_unreadable',
                  'The stored credentials for ghcr.io cannot be read; store them again.',
                ),
              ),
      });
      for (
        let round = 0;
        round < 10 && (await w.subject.run(ORG, w.deployment.id, () => NOW)) === 'wait';
        round++
      )
        w.agentsFinish();
      expect(w.deployment).toMatchObject({
        state: 'failed',
        error: 'The stored credentials for ghcr.io cannot be read; store them again.',
      });
      expect([...w.queued.values()].some((a) => a.kind === 'pullImage')).toBe(false);
    });

    it('lets the run be retried when the credentials cannot be loaded at all', async () => {
      const w = world({ login: () => Promise.reject(new Error('connection lost')) });
      await expect(w.subject.run(ORG, w.deployment.id, () => NOW)).rejects.toThrow(
        'connection lost',
      );
      expect(w.deployment.state).toBe('queued');
    });
  });

  describe('deploy.strategy: recreate (ADR 0038)', () => {
    const OTHER = '0190f5a8-7b1c-7e2d-8f3a-00000000000b';
    const serving = (index: number, nodeId = NODE): StoredAllocation => ({
      id: `alloc-serving-${String(index)}`,
      releaseId: '0190f5a8-7b1c-7e2d-8f3a-00000000000e',
      index,
      nodeId,
      container: `sk-billing-api-0123456789ab-r0-${String(index)}`,
      port: 3000,
      route: { hosts: ['old.acme.example.com'], tls: 'auto' },
      ...DEFAULT_LIMITS,
    });
    const recreating = (options: Parameters<typeof world>[0] = {}) =>
      world({
        config: { ...config, deploy: { strategy: 'recreate' } },
        plan: { build: false, release: false, recreate: true },
        serving: [serving(0)],
        ...options,
      });
    type W = ReturnType<typeof world>;
    /** Runs until the deployment waits for a step whose key holds `until`, or to its end. */
    const drive = async (w: W, until?: string) => {
      for (let round = 0; round < 30; round++) {
        if ((await w.subject.run(ORG, w.deployment.id, () => NOW)) === 'done') return;
        if (until && [...w.queued.keys()].some((key) => key.includes(until))) return;
        w.agentsFinish();
      }
      throw new Error('the deployment did not end');
    };
    const steps = (w: W) => [...w.queued.keys()].map((key) => key.split(':').slice(2).join(':'));
    const ended = (w: W) =>
      w.events.filter((e) => /^deployment\.(failed|restored)$/.test(e.type)).map((e) => e.payload);

    it('stops the previous release before the new one starts, then removes it', async () => {
      const w = recreating();
      await drive(w);
      expect(w.deployment).toMatchObject({ state: 'succeeded', error: null });
      expect([...w.queued.values()].map((a) => a.kind)).toEqual([
        'ensureNetwork',
        'pullImage',
        'upsertRoute',
        'stopContainer',
        'createContainer',
        'startContainer',
        'healthCheck',
        'upsertRoute',
        'removeContainer',
      ]);
      const page = [...w.queued.values()].find((a) => a.kind === 'upsertRoute')?.action;
      expect(page?.case === 'upsertRoute' && page.value.route).toMatchObject({
        hosts: ['old.acme.example.com'],
        maintenance: true,
        upstreams: [],
      });
      expect(w.allocations.map((a) => a.stopped)).toEqual([true, false]);
    });

    it('takes the room of the release it stops, also beside the control plane', async () => {
      const facts = {
        architecture: 'amd64',
        cpu_count: 2,
        memory_bytes: 2 ** 31,
        reserved_cpu_millis: 1000,
        reserved_memory_bytes: 2 ** 30,
      };
      const node = {
        id: NODE,
        name: 'cp',
        status: 'ready',
        lastHeartbeatAt: NOW,
        labels: {},
        facts,
      };
      const w = recreating({ nodes: [node] });
      await drive(w);
      expect(w.deployment.state).toBe('succeeded');
    });

    it('fails, holds the application, and frees it once the previous release is back', async () => {
      // The secret goes away while the previous release is stopped: nothing can be created.
      const w = recreating({ secrets: [] });
      await drive(w, ':restart:');
      expect(w.deployment).toMatchObject({
        state: 'failed',
        restoring: true,
        error: 'A secret the release references is not set.',
      });
      // The new release keeps its replicas placed until then: its servers may still hold them.
      expect(w.allocations.map((a) => a.stopped)).toEqual([false, false]);
      w.agentsFinish();
      await drive(w);
      expect(steps(w).slice(-3)).toEqual([
        'restart:sk-billing-api-0123456789ab-r0-0',
        'recheck:sk-billing-api-0123456789ab-r0-0',
        `restore:${NODE}`,
      ]);
      expect(w.deployment).toMatchObject({ state: 'failed', restoring: false });
      expect(w.allocations.map((a) => a.stopped)).toEqual([false, true]);
      expect(ended(w)).toMatchObject([{ routing: 'restore_previous' }, { outcome: 'complete' }]);
      expect(w.released).toContain(APP);
      // Woken again, it does nothing more.
      const before = w.queued.size;
      expect(await w.subject.run(ORG, w.deployment.id, () => NOW)).toBe('done');
      expect([w.queued.size, ended(w).length]).toEqual([before, 2]);
    });

    it('puts the previous release back when a value is only read after it stopped (#314)', async () => {
      const w = recreating({
        config: {
          ...config,
          deploy: { strategy: 'recreate' },
          run: { port: 3000, healthcheck: { path: '/health', interval: `${'9'.repeat(29)}h` } },
        },
      });
      await drive(w);
      expect(w.deployment).toMatchObject({
        state: 'failed',
        restoring: false,
        error: 'The duration value is invalid.',
      });
      // The release that served has the same value: it comes back without its check.
      expect(steps(w).slice(-3)).toEqual([
        'cleanup:0',
        'restart:sk-billing-api-0123456789ab-r0-0',
        `restore:${NODE}`,
      ]);
    });

    it('puts the previous release back after a cancellation, once what was under way has ended', async () => {
      const w = recreating();
      await drive(w, ':start:');
      w.cancel();
      const before = w.queued.size;
      expect(await w.subject.run(ORG, w.deployment.id, () => NOW)).toBe('wait');
      expect(w.queued.size).toBe(before);
      w.agentsFinish();
      await drive(w);
      expect(steps(w).slice(before)).toEqual([
        'cleanup:0',
        'restart:sk-billing-api-0123456789ab-r0-0',
        'recheck:sk-billing-api-0123456789ab-r0-0',
        `restore:${NODE}`,
      ]);
      expect(w.deployment).toMatchObject({
        state: 'cancelled',
        restoring: false,
        error: 'Cancelled by a user.',
      });
    });

    it('says so when the previous release did not come back', async () => {
      const w = recreating({ secrets: [] });
      await drive(w, ':restart:');
      for (let round = 0; round < 10 && w.deployment.restoring; round++) {
        for (const key of w.queued.keys())
          if (key.includes(':restart:')) w.outcomes.set(key, { state: 'compensated' });
        await w.subject.run(ORG, w.deployment.id, () => NOW);
      }
      expect(w.deployment).toMatchObject({
        state: 'failed',
        restoring: false,
        error:
          'A secret the release references is not set. The previous release could not be put back: check its server, then deploy again.',
      });
      expect(ended(w)).toMatchObject([{}, { outcome: 'incomplete' }]);
    });

    it('asks nothing of a server that was removed, and does not wait for it', async () => {
      const nodes = [NODE, OTHER].map((id, index) => ({
        id,
        name: `edge-${String(index + 1)}`,
        status: 'ready',
        lastHeartbeatAt: NOW,
        labels: {},
        facts: READY_FACTS,
      }));
      // Removed before the deployment: the replica it held is replaced, not stopped.
      const before = recreating({ nodes, serving: [serving(0), serving(1, OTHER)] });
      before.removeServer(OTHER);
      await drive(before);
      expect(before.deployment.state).toBe('succeeded');
      expect(
        [...before.queued.values()].some((a) => a.nodeId === OTHER && a.kind === 'stopContainer'),
      ).toBe(false);
      expect(
        before.allocations.filter((a) => a.id.startsWith('alloc-serving')).every((a) => a.stopped),
      ).toBe(true);

      // Removed while the new release starts there: the previous one comes back elsewhere.
      const during = recreating({
        nodes,
        config: {
          ...config,
          deploy: { strategy: 'recreate' },
          scale: { replicas: 1, placement: { nodes: ['edge-2'] } },
        },
      });
      await drive(during, ':start:');
      during.removeServer(OTHER);
      during.cancel();
      await drive(during);
      expect(steps(during).some((step) => step.startsWith('cleanup'))).toBe(false);
      expect(steps(during).slice(-3)).toEqual([
        'restart:sk-billing-api-0123456789ab-r0-0',
        'recheck:sk-billing-api-0123456789ab-r0-0',
        `restore:${NODE}`,
      ]);
      expect(during.deployment.restoring).toBe(false);
    });
  });

  describe('an application with volumes (ADR 0038)', () => {
    const OTHER = '0190f5a8-7b1c-7e2d-8f3a-00000000000b';
    const node = (id: string, name: string, facts: NodeView['facts'] = READY_FACTS): NodeView => ({
      id,
      name,
      status: 'ready',
      lastHeartbeatAt: NOW,
      labels: {},
      facts,
    });
    const volume = (name: string, overrides: Partial<StoredVolume> = {}): StoredVolume => ({
      id: `volume-${name}`,
      name,
      dockerName: dockerVolumeName(APP, name),
      sizeBytes: 5 * 2 ** 30,
      usedBytes: null,
      measuredAt: null,
      nodeId: OTHER,
      serverName: 'edge-2',
      serverRemoved: false,
      detachedAt: null,
      removal: null,
      madeAt: NOW,
      ...overrides,
    });
    const files = (options: Parameters<typeof world>[0] = {}, ...names: string[]) =>
      world({
        nodes: [node(NODE, 'edge-1'), node(OTHER, 'edge-2')],
        config: { ...config, volumes: names.map((name) => ({ name, path: `/srv/${name}` })) },
        plan: { build: false, release: false, recreate: true },
        ...options,
      });
    const drive = async (w: ReturnType<typeof world>) => {
      for (
        let round = 0;
        round < 20 && (await w.subject.run(ORG, w.deployment.id, () => NOW)) === 'wait';
        round++
      )
        w.agentsFinish();
    };
    const changes = (w: ReturnType<typeof world>) =>
      w.events
        .filter((event) => event.type.startsWith('volume.'))
        .map((event) => [event.type, event.payload['name'], event.payload['nodeId']]);

    it('records each volume where the first release is placed, then makes and mounts it', async () => {
      const w = files({}, 'uploads');
      await drive(w);
      expect(w.deployment.state).toBe('succeeded');
      expect(w.volumes).toMatchObject([
        {
          name: 'uploads',
          dockerName: 'sk-vol-0123456789ab-uploads',
          nodeId: NODE,
          detachedAt: null,
          madeAt: NOW,
        },
      ]);
      expect(changes(w)).toEqual([
        ['volume.created', 'uploads', NODE],
        ['volume.made', 'uploads', NODE],
      ]);
      const kinds = [...w.queued.values()].map((action) => action.kind);
      expect(kinds.indexOf('ensureVolume')).toBeGreaterThan(-1);
      expect(kinds.indexOf('ensureVolume')).toBeLessThan(kinds.indexOf('createContainer'));
      const created = [...w.queued.values()].find((a) => a.kind === 'createContainer')?.action;
      expect(created?.case === 'createContainer' && created.value.spec?.mounts).toMatchObject([
        {
          containerPath: '/srv/uploads',
          source: { case: 'volumeName', value: 'sk-vol-0123456789ab-uploads' },
        },
      ]);
    });

    it('keeps the size the release declares, from the moment it is placed', async () => {
      const declared = (size: string) => ({
        config: { ...config, volumes: [{ name: 'uploads', path: '/srv/uploads', size }] },
      });
      const first = files(declared('10Gi'));
      await drive(first);
      expect(first.volumes).toMatchObject([{ name: 'uploads', sizeBytes: 10 * 2 ** 30 }]);
      // A later release raises it; one that says the same changes nothing.
      const raised = files({ volumes: [volume('uploads')], ...declared('20Gi') });
      await raised.subject.run(ORG, raised.deployment.id, () => NOW);
      expect(raised.volumes).toMatchObject([{ sizeBytes: 20 * 2 ** 30 }]);
      expect(raised.events.find((event) => event.type === 'volume.resized')?.payload).toMatchObject(
        { name: 'uploads', from: 5 * 2 ** 30, to: 20 * 2 ** 30 },
      );
      const same = files({ volumes: [volume('uploads')] }, 'uploads');
      await drive(same);
      expect(changes(same)).toEqual([]);
    });

    it('runs where its data is, and attaches again an entry that came back', async () => {
      // edge-1 would come first: the data is on edge-2. `logs` is new, and goes there too.
      const w = files({ volumes: [volume('uploads', { detachedAt: NOW })] }, 'uploads', 'logs');
      await drive(w);
      expect(w.deployment.state).toBe('succeeded');
      expect(w.allocations).toMatchObject([{ nodeId: OTHER }]);
      expect(w.volumes).toMatchObject([
        { name: 'uploads', detachedAt: null },
        { name: 'logs', nodeId: OTHER, detachedAt: null },
      ]);
      expect(changes(w)).toEqual([
        ['volume.created', 'logs', OTHER],
        ['volume.attached', 'uploads', OTHER],
        ['volume.made', 'logs', OTHER],
      ]);
      // The server may create the one it never made, and not the one that holds data.
      const ensured = [...w.queued.values()].flatMap(({ action }) =>
        action.case === 'ensureVolume' ? [[action.value.name, action.value.mustExist]] : [],
      );
      expect(ensured).toEqual([
        ['sk-vol-0123456789ab-uploads', true],
        ['sk-vol-0123456789ab-logs', false],
      ]);
    });

    it('starts nothing while the data of a volume it names is being deleted', async () => {
      const w = files(
        {
          volumes: [
            volume('uploads', {
              detachedAt: NOW,
              removal: {
                askedAt: NOW,
                deadline: new Date(NOW.getTime() + 300_000),
                state: 'queued',
                error: null,
              },
            }),
          ],
        },
        'uploads',
      );
      await drive(w);
      expect(w.deployment).toMatchObject({
        state: 'failed',
        error:
          'A volume of this application is being deleted, as it was asked. Nothing was started. Deploy again once it is gone, to start with a new one.',
      });
      expect(w.volumes).toMatchObject([{ name: 'uploads', detachedAt: NOW }]);
      expect([...w.queued.values()].some(({ kind }) => kind === 'ensureVolume')).toBe(false);
    });

    it('detaches what a release no longer names once it serves, and deletes nothing', async () => {
      const w = files({ volumes: [volume('uploads'), volume('cache')] }, 'uploads');
      await drive(w);
      expect(w.volumes).toMatchObject([
        { name: 'uploads', detachedAt: null },
        { name: 'cache', detachedAt: NOW },
      ]);
      expect(changes(w)).toEqual([['volume.detached', 'cache', OTHER]]);
      expect([...w.queued.values()].some((action) => action.kind === 'removeVolume')).toBe(false);
    });

    it('detaches nothing while a release that mounts it may come back, or after a stop', async () => {
      const failed = files({ volumes: [volume('uploads')], secrets: [] });
      await drive(failed);
      expect(failed.deployment.state).toBe('failed');
      const stopped = files({
        volumes: [volume('uploads')],
        plan: { build: false, release: false, stop: true },
      });
      await drive(stopped);
      expect(stopped.deployment.state).toBe('succeeded');
      for (const w of [failed, stopped]) {
        expect(w.volumes).toMatchObject([{ name: 'uploads', detachedAt: null }]);
        expect(changes(w)).toEqual([]);
      }
    });

    it('fails in plain words when the server of its data cannot take it', async () => {
      const full = files(
        {
          nodes: [
            node(NODE, 'edge-1'),
            node(OTHER, 'edge-2', { ...READY_FACTS, memory_bytes: 2 ** 20 }),
          ],
          volumes: [volume('uploads')],
        },
        'uploads',
      );
      await drive(full);
      expect(full.deployment.error).toBe(
        'The volumes of this application are on edge-2, so it runs only there, and that server cannot take it now: not enough free memory.',
      );
      const lost = files(
        {
          nodes: [node(NODE, 'edge-1')],
          volumes: [volume('uploads', { serverRemoved: true })],
        },
        'uploads',
      );
      await drive(lost);
      expect(lost.deployment.error).toMatch(
        /^The data of this application is on a server that was removed\./,
      );
      const split = files(
        { volumes: [volume('uploads'), volume('cache', { nodeId: NODE, serverName: 'edge-1' })] },
        'uploads',
        'cache',
      );
      await drive(split);
      expect(split.deployment.error).toMatch(
        /^The volumes of this application are on different servers,/,
      );
      for (const w of [full, lost, split]) expect(w.allocations).toEqual([]);
    });
  });

  describe('an application that refers to a database (ADR 0038)', () => {
    const OTHER = '0190f5a8-7b1c-7e2d-8f3a-00000000000b';
    const node = (id: string, name: string, overrides: Partial<NodeView> = {}): NodeView => ({
      id,
      name,
      status: 'ready',
      lastHeartbeatAt: NOW,
      labels: {},
      facts: { ...READY_FACTS, agent_version: '0.1.0' },
      ...overrides,
    });
    const ledger: ReferencedDatabase = {
      name: 'ledger-db',
      state: 'running',
      nodeId: OTHER,
      serverName: 'edge-2',
      serverRemoved: false,
      allocationId: 'the-database',
    };
    const referring = { ...config, databases: [{ ref: 'ledger-db', env: 'LEDGER_URL' }] };
    const queries = (options: Parameters<typeof world>[0] = {}) =>
      world({
        nodes: [node(NODE, 'edge-1'), node(OTHER, 'edge-2')],
        config: { ...referring, release: { command: ['migrate'] } },
        plan: { build: false, release: true },
        databases: [ledger],
        ...options,
      });
    const drive = async (w: ReturnType<typeof world>) => {
      for (
        let round = 0;
        round < 20 && (await w.subject.run(ORG, w.deployment.id, () => NOW)) === 'wait';
        round++
      )
        w.agentsFinish();
    };

    it('runs on its server, and its release task and replica get the connection string', async () => {
      const w = queries();
      await drive(w);
      expect(w.deployment.state).toBe('succeeded');
      expect(w.allocations.map((a) => a.nodeId)).toEqual([OTHER]);
      const secrets = [...w.queued.values()].flatMap(({ action }) =>
        action.case === 'createContainer' || action.case === 'runReleaseTask'
          ? [action.value.spec?.secrets.map(({ name }) => name)]
          : [],
      );
      expect(secrets).toEqual([
        ['DATABASE_URL', 'LEDGER_URL'],
        ['DATABASE_URL', 'LEDGER_URL'],
      ]);
      expect(JSON.stringify(w.events)).not.toContain('fixture');
    });

    it('runs elsewhere, without room beside it, once the private network joins both servers', async () => {
      const joined = (id: string, name: string, third: number, facts = {}) =>
        node(id, name, {
          wireguardIp: `10.210.3.${String(third)}`,
          wireguardPublicKey: `${'k'.repeat(43)}=`,
          privateNetworkUnready: '',
          facts: { ...READY_FACTS, agent_version: '0.1.0', ...facts },
        });
      const placed = async (first: NodeView, room = {}) => {
        const w = queries({
          pool: '10.216.0.0/13',
          nodes: [first, joined(OTHER, 'edge-2', 2, room)],
        });
        w.given.set('the-database', { nodeId: OTHER, index: 0, host: 2 });
        await w.subject.run(ORG, w.deployment.id, () => NOW);
        return w;
      };
      // The server of its database comes first while it has room: elsewhere, each query crosses
      // the network.
      const near = await placed(joined(NODE, 'edge-1', 1));
      expect(near.allocations.map((a) => a.nodeId)).toEqual([OTHER]);
      const full = { memory_bytes: 2 ** 20 };
      const w = await placed(joined(NODE, 'edge-1', 1), full);
      expect(w.allocations.map((a) => a.nodeId)).toEqual([NODE]);
      const old = await placed(joined(NODE, 'edge-1', 1, { agent_version: '0.1.0-beta.3' }), full);
      expect(old.deployment.error).toMatch(/edge-1: it does not reach the databases/);
      expect(old.allocations).toEqual([]);
    });

    it('fails with its reason when the database cannot be reached, stopped or is gone', async () => {
      const full = queries({
        nodes: [
          node(NODE, 'edge-1'),
          node(OTHER, 'edge-2', { facts: { ...READY_FACTS, memory_bytes: 2 ** 20 } }),
        ],
      });
      await drive(full);
      expect(full.deployment.error).toBe(
        'This application refers to ledger-db on edge-2. Without the private network it runs only there, and that server cannot take it now: not enough free memory.',
      );
      const stopped = queries({ databases: [{ ...ledger, state: 'stopped' }] });
      await drive(stopped);
      expect(stopped.deployment.error).toMatch(/refers to ledger-db, which is stopped\./);
      for (const w of [full, stopped]) expect(w.allocations).toEqual([]);
      // Deleted once the release was placed.
      const gone = queries({ gone: 'ledger-db' });
      await drive(gone);
      expect(gone.deployment).toMatchObject({
        state: 'failed',
        error: expect.stringMatching(/ledger-db, and the environment has no such/) as string,
      });
      expect([...gone.queued.values()].some((a) => a.kind === 'runReleaseTask')).toBe(false);
    });
  });

  it('asks nothing of a removed server when a rolling deployment fails on it', async () => {
    const w = world();
    for (let round = 0; round < 10; round++) {
      await w.subject.run(ORG, w.deployment.id, () => NOW);
      if ([...w.queued.keys()].some((key) => key.includes(':start:'))) break;
      w.agentsFinish();
    }
    w.removeServer(NODE);
    expect(await w.subject.run(ORG, w.deployment.id, () => NOW)).toBe('done');
    expect(w.deployment.error).toBe('Step start expired.');
    expect([...w.queued.keys()].some((key) => key.includes(':cleanup:'))).toBe(false);
    expect(w.allocations.every((a) => a.stopped)).toBe(true);
  });

  it('fails cleanly when the image cannot be resolved', async () => {
    const w = world({
      resolve: () =>
        Promise.reject(
          new InvalidInputError('image_resolution_failed', 'Could not resolve the tag.'),
        ),
    });
    expect(await w.subject.run(ORG, w.deployment.id, () => NOW)).toBe('done');
    expect(w.deployment).toMatchObject({ state: 'failed', error: 'Could not resolve the tag.' });
    expect(w.queued.size).toBe(0);
  });

  it('fails a deployment whose secret disappeared, and stops what it created', async () => {
    const w = world({ secrets: [] });
    for (
      let round = 0;
      round < 10 && (await w.subject.run(ORG, w.deployment.id, () => NOW)) === 'wait';
      round++
    )
      w.agentsFinish();
    expect(w.deployment).toMatchObject({
      state: 'failed',
      error: 'A secret the release references is not set.',
    });
    expect([...w.queued.values()].some((a) => a.kind === 'createContainer')).toBe(false);
    expect(w.allocations.every((a) => a.stopped)).toBe(true);
    expect(w.released).toEqual([APP]);
  });

  it('cleans up a deployment cancelled through the API once', async () => {
    const w = world();
    for (let round = 0; round < 10; round++) {
      await w.subject.run(ORG, w.deployment.id, () => NOW);
      w.agentsFinish();
      if ([...w.queued.values()].some((a) => a.kind === 'createContainer')) break;
    }
    w.cancel();
    expect(await w.subject.run(ORG, w.deployment.id, () => NOW)).toBe('done');
    expect([...w.queued.keys()].filter((key) => key.includes(':cleanup:'))).toHaveLength(1);
    expect(w.allocations.every((a) => a.stopped)).toBe(true);
    // Nothing is left to clean up the second time.
    await w.subject.run(ORG, w.deployment.id, () => NOW);
    expect([...w.queued.keys()].filter((key) => key.includes(':cleanup:'))).toHaveLength(1);
  });
});
