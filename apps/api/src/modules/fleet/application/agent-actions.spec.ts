import { create, fromBinary, toBinary, toJsonString } from '@bufbuild/protobuf';
import {
  type DomainEvent,
  InvalidInputError,
  organizationSuspendedError,
  type SuspensionReason,
} from '@shipkeep/domain';
import {
  ActionRequestSchema,
  ActionResult_ImageRemovalResult_Outcome as ImageRemoval,
  ActionUpdateSchema,
  CollectFactsSchema,
  ConfigurePeersSchema,
  ConfigurePrivateNetworkSchema,
  OperationState,
  PullImageSchema,
  RemoveImageSchema,
  StartContainerSchema,
} from '@shipkeep/proto-ts';

import type { DomainEventBus } from '../../../platform/events/domain-event-bus';
import type {
  AgentActionChange,
  AgentActionEntry,
  AgentActionRecord,
} from '../domain/agent-action';
import type { NodeRecord } from '../domain/node';

import type { OrganizationSuspensions } from '../../organizations/application/organization-suspensions';

import { AgentActions } from './agent-actions';
import { MemoryNodeStore } from './fakes.spec-helpers';
import type { AgentActionStore, FleetTransaction, NodeImageStore } from './ports';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0123456789ab';
const NODE = '0190f5a8-7b1c-7e2d-8f3a-0123456789ac';
const ACTION = '0190f5a8-7b1c-7e2d-8f3a-0123456789ad';
const APP = '0190f5a8-7b1c-7e2d-8f3a-0123456789ae';
const DEPLOYMENT = '0190f5a8-7b1c-7e2d-8f3a-0123456789af';

function setup() {
  const nodes = new MemoryNodeStore();
  const node: NodeRecord = {
    id: NODE,
    organizationId: ORG,
    name: 'edge-1',
    status: 'ready',
    labels: {},
    facts: { hostname: 'edge-1' },
    publicAddresses: [],
    leaseEpoch: 1,
    createdAt: new Date(0),
    lastHeartbeatAt: null,
  };
  nodes.nodes.push(node);
  let record: Partial<AgentActionRecord> = {
    id: ACTION,
    organizationId: ORG,
    nodeId: NODE,
    kind: 'collect_facts',
  };
  const inserted: AgentActionRecord[] = [];
  const history: AgentActionEntry[] = [];
  const busy = { value: false };
  const pages: unknown[][] = [];
  const applied: AgentActionChange[] = [];
  const store = {
    apply: (_org: string, _node: string, _id: string, change: AgentActionChange) => {
      applied.push(change);
      return Promise.resolve({ ...record, ...change } as unknown as AgentActionRecord);
    },
    findByKey: () => Promise.resolve(undefined),
    hasUnfinished: () => Promise.resolve(busy.value),
    insert: (row: AgentActionRecord) => {
      inserted.push(row);
      return Promise.resolve(true);
    },
    forApplication: (...args: unknown[]) => {
      pages.push(args);
      return Promise.resolve(history);
    },
  } as unknown as AgentActionStore;
  const transaction = {
    runTenant: <T>(_organizationId: string, work: () => Promise<T>) => work(),
  } as unknown as FleetTransaction;
  const published: DomainEvent[] = [];
  const events = {
    publish: (batch: DomainEvent[]) => Promise.resolve(void published.push(...batch)),
  } as unknown as DomainEventBus;
  /** The organization's suspension reason, or null while it is not suspended. */
  const suspension: { reason: SuspensionReason | null } = { reason: null };
  const suspensions = {
    assertNotSuspended: (organizationId: string) =>
      organizationId === ORG && suspension.reason
        ? Promise.reject(organizationSuspendedError(suspension.reason))
        : Promise.resolve(),
  } as unknown as OrganizationSuspensions;
  /** What was recorded of the images its nodes hold (#217). */
  const images: unknown[][] = [];
  const imageStore = {
    pulled: (...args: unknown[]) => Promise.resolve(void images.push(['pulled', ...args])),
    gone: (...args: unknown[]) => Promise.resolve(void images.push(['gone', ...args])),
  } as unknown as NodeImageStore;
  return {
    nodes,
    images,
    published,
    /** What the action that its agent answers was. */
    answering: (action: Pick<AgentActionRecord, 'kind' | 'payload'>) => {
      record = { ...record, ...action };
    },
    applied,
    inserted,
    history,
    pages,
    busy,
    suspension,
    actions: new AgentActions(store, nodes, transaction, events, suspensions, imageStore),
  };
}

describe('the images a node holds (#217)', () => {
  const IMAGE = `registry.example.com/acme/api@sha256:${'a'.repeat(64)}`;
  const NOW = new Date('2026-12-20T12:00:00Z');
  const pull = (w: ReturnType<typeof setup>, imageRef: string) =>
    w.actions.enqueue(
      {
        organizationId: ORG,
        nodeId: NODE,
        idempotencyKey: 'd:1:pull',
        action: { case: 'pullImage', value: create(PullImageSchema, { imageRef }) },
        deadline: new Date(NOW.getTime() + 60_000),
        actor: { kind: 'system' },
      },
      NOW,
    );

  it('are those it was asked to pull, whoever asked', async () => {
    const w = setup();
    await pull(w, IMAGE);
    expect(w.images).toEqual([['pulled', ORG, NODE, IMAGE, NOW]]);
  });

  it('leave out a reference its agent refuses, whose pull fails as before', async () => {
    const w = setup();
    for (const reference of ['nginx:latest', `${'a'.repeat(500)}@sha256:${'a'.repeat(64)}`])
      await expect(pull(w, reference)).resolves.toMatchObject({ created: true });
    expect(w.images).toEqual([]);
  });

  it.each([
    ['removed', ImageRemoval.REMOVED, true, [IMAGE]],
    ['absent', ImageRemoval.ABSENT, true, []],
    ['in use', ImageRemoval.IN_USE, false, []],
    ['tagged', ImageRemoval.TAGGED, false, []],
    ['nothing this release knows', ImageRemoval.UNSPECIFIED, false, []],
  ])(
    'answered %s: forgotten once it is gone, and audited once its agent removed it',
    async (_, outcome, gone, audited) => {
      const w = setup();
      w.answering({
        kind: 'removeImage',
        payload: toBinary(
          ActionRequestSchema,
          create(ActionRequestSchema, {
            action: { case: 'removeImage', value: create(RemoveImageSchema, { imageRef: IMAGE }) },
          }),
        ),
      });
      await w.actions.record(
        { organizationId: ORG, nodeId: NODE, serial: '01' },
        create(ActionUpdateSchema, {
          actionId: ACTION,
          state: OperationState.SUCCEEDED,
          result: { result: { case: 'imageRemoval', value: { outcome } } },
        }),
        NOW,
      );
      expect(w.images).toEqual(gone ? [['gone', ORG, NODE, ACTION]] : []);
      const removed = w.published.filter(({ type }) => type === 'fleet.node.image_removed');
      expect(removed.map(({ payload }) => payload['image'])).toEqual(audited);
    },
  );

  it('are not touched by the answer to another action', async () => {
    const w = setup();
    w.answering({
      kind: 'pullImage',
      payload: toBinary(
        ActionRequestSchema,
        create(ActionRequestSchema, {
          action: { case: 'pullImage', value: create(PullImageSchema, { imageRef: IMAGE }) },
        }),
      ),
    });
    await w.actions.record(
      { organizationId: ORG, nodeId: NODE, serial: '01' },
      create(ActionUpdateSchema, {
        actionId: ACTION,
        state: OperationState.SUCCEEDED,
        result: {
          result: { case: 'imageRemoval', value: { outcome: ImageRemoval.REMOVED } },
        },
      }),
    );
    expect(w.images).toEqual([]);
  });
});

describe('the secrets of an action leave the queue', () => {
  const PASSWORD = 'fakePasswordOfLettersAndDigits0123456789abc';
  const ADMINISTRATOR = 'fakePasswordOfTheAdministrator0123456789abc';
  const record = {
    id: ACTION,
    organizationId: ORG,
    nodeId: NODE,
    kind: 'configureDatabase',
    idempotencyKey: 'db:1:configure',
    error: null,
    holdsSecrets: true,
    payload: toBinary(
      ActionRequestSchema,
      create(ActionRequestSchema, {
        action: {
          case: 'configureDatabase',
          value: {
            containerId: 'sk-billing-db',
            database: 'app',
            logins: [{ name: 'app', password: PASSWORD }],
            administratorPassword: ADMINISTRATOR,
          },
        },
      }),
    ),
  } as unknown as AgentActionRecord;
  function queue(expired: AgentActionRecord[] = [], stored = record) {
    const kept: Uint8Array[] = [];
    const store = {
      apply: (_org: string, _node: string, _id: string, change: AgentActionChange) =>
        Promise.resolve({ ...stored, ...change }),
      expire: () => Promise.resolve(expired),
      replacePayload: (_org: string, _id: string, payload: Uint8Array, held: boolean) => {
        expect(held).toBe(false);
        kept.push(payload);
        return Promise.resolve();
      },
    } as unknown as AgentActionStore;
    const actions = new AgentActions(
      store,
      new MemoryNodeStore(),
      {
        runTenant: <T>(_organizationId: string, work: () => Promise<T>) => work(),
      } as unknown as FleetTransaction,
      { publish: () => Promise.resolve() } as unknown as DomainEventBus,
      {} as OrganizationSuspensions,
      {} as NodeImageStore,
    );
    return {
      actions,
      texts: () =>
        kept.map((bytes) =>
          toJsonString(ActionRequestSchema, fromBinary(ActionRequestSchema, bytes)),
        ),
    };
  }

  it.each([
    ['succeeded', OperationState.SUCCEEDED],
    ['failed', OperationState.FAILED],
    ['compensated', OperationState.COMPENSATED],
  ])('once it has %s, and nothing else does', async (_what, state) => {
    const { actions, texts } = queue();
    const identity = { organizationId: ORG, nodeId: NODE, serial: '01' };
    for (const running of [OperationState.PENDING, OperationState.RUNNING])
      await actions.record(
        identity,
        create(ActionUpdateSchema, { actionId: ACTION, state: running }),
      );
    expect(texts()).toEqual([]);
    await actions.record(identity, create(ActionUpdateSchema, { actionId: ACTION, state }));
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).not.toContain(PASSWORD);
    expect(texts()[0]).not.toContain(ADMINISTRATOR);
    expect(texts()[0]).toContain('"name":"app"');
  });

  it('once it expired, when its server is not sent it again', async () => {
    const { actions, texts } = queue([{ ...record, state: 'expired' }]);
    await actions.expireOverdue(ORG, NODE, new Date());
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).not.toContain(PASSWORD);
    expect(texts()[0]).not.toContain(ADMINISTRATOR);
  });

  it('and so do the random bytes and the password of a backup, unless its server is still to hear it expired', async () => {
    const line = `shipkeep-backup 1 ${ACTION} postgresql-18 ${'c'.repeat(64)}`;
    const dump = {
      ...record,
      kind: 'dumpDatabase',
      payload: toBinary(
        ActionRequestSchema,
        create(ActionRequestSchema, {
          action: {
            case: 'dumpDatabase',
            value: {
              containerId: 'sk-billing-db',
              database: 'app',
              s3Target: { objectKey: 'a/b', firstLine: line },
              administratorPassword: ADMINISTRATOR,
            },
          },
        }),
      ),
    } as unknown as AgentActionRecord;
    const { actions, texts } = queue([{ ...dump, state: 'expired' }], dump);
    await actions.expireOverdue(ORG, NODE, new Date());
    expect(texts()).toEqual([]);
    await actions.record(
      { organizationId: ORG, nodeId: NODE, serial: '01' },
      create(ActionUpdateSchema, { actionId: ACTION, state: OperationState.SUCCEEDED }),
    );
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).not.toContain('c'.repeat(64));
    expect(texts()[0]).not.toContain(ADMINISTRATOR);
    expect(texts()[0]).toContain('"objectKey":"a/b"');
  });

  it('and so do the key and the passwords of a restore, and an expired one is not sent again', async () => {
    const identity = 'AGE-SECRET-KEY-PQ-1FAKE';
    const line = `shipkeep-backup 1 ${ACTION} postgresql-18 ${'c'.repeat(64)}`;
    const restore = {
      ...record,
      kind: 'restoreDatabase',
      payload: toBinary(
        ActionRequestSchema,
        create(ActionRequestSchema, {
          action: {
            case: 'restoreDatabase',
            value: {
              containerId: 'sk-billing-db',
              database: 'app',
              login: { name: 'app', password: PASSWORD },
              administratorPassword: ADMINISTRATOR,
              s3Target: { objectKey: 'a/b', identity, firstLine: line },
            },
          },
        }),
      ),
    } as unknown as AgentActionRecord;
    const { actions, texts } = queue([{ ...restore, state: 'expired' }], restore);
    await actions.expireOverdue(ORG, NODE, new Date());
    await actions.record(
      { organizationId: ORG, nodeId: NODE, serial: '01' },
      create(ActionUpdateSchema, { actionId: ACTION, state: OperationState.SUCCEEDED }),
    );
    expect(texts()).toHaveLength(2);
    for (const text of texts()) {
      expect(text).not.toContain(identity);
      expect(text).not.toContain(PASSWORD);
      expect(text).not.toContain(ADMINISTRATOR);
      expect(text).not.toContain('c'.repeat(64));
      expect(text).toContain('"objectKey":"a/b"');
    }
  });
});

describe('the values of the variables of a container', () => {
  const VALUE = 'fake-secret-value';
  const container = {
    id: ACTION,
    organizationId: ORG,
    nodeId: NODE,
    kind: 'createContainer',
    idempotencyKey: 'd:1:create',
    state: 'expired',
    error: null,
    holdsSecrets: true,
    payload: toBinary(
      ActionRequestSchema,
      create(ActionRequestSchema, {
        action: {
          case: 'createContainer',
          value: {
            spec: {
              name: 'sk-api-1',
              secrets: [{ name: 'API_KEY', version: 3, value: new TextEncoder().encode(VALUE) }],
            },
          },
        },
      }),
    ),
  } as unknown as AgentActionRecord;
  const identity = { organizationId: ORG, nodeId: NODE, serial: '01' };

  /** A queue of this one action, as the store keeps it. */
  function queue(stored: AgentActionRecord, changes: boolean) {
    const row = { ...stored };
    const store = {
      apply: (_org: string, _node: string, _id: string, change: AgentActionChange) =>
        Promise.resolve(changes ? { ...row, ...change } : undefined),
      findById: () => Promise.resolve(row),
      expire: () => Promise.resolve([row]),
      replacePayload: (_org: string, _id: string, payload: Uint8Array, held: boolean) =>
        Promise.resolve(void Object.assign(row, { payload, holdsSecrets: held })),
    } as unknown as AgentActionStore;
    const actions = new AgentActions(
      store,
      new MemoryNodeStore(),
      {
        runTenant: <T>(_organizationId: string, work: () => Promise<T>) => work(),
      } as unknown as FleetTransaction,
      { publish: () => Promise.resolve() } as unknown as DomainEventBus,
      {} as OrganizationSuspensions,
      {} as NodeImageStore,
    );
    return { actions, row };
  }

  it('leave the queue with its end, their names and versions stay', async () => {
    const { actions, row } = queue({ ...container, state: 'running' }, true);
    await actions.record(
      identity,
      create(ActionUpdateSchema, { actionId: ACTION, state: OperationState.SUCCEEDED }),
    );
    expect(row.holdsSecrets).toBe(false);
    expect(Buffer.from(row.payload).includes(VALUE)).toBe(false);
    expect(
      toJsonString(ActionRequestSchema, fromBinary(ActionRequestSchema, row.payload)),
    ).toContain('{"name":"API_KEY","version":3}');
  });

  // The agent's journal knows the action by the hash of what it was sent: without the values, it
  // would refuse the same action, and never undo it (#484, #850).
  it('stay while an expired one may still be sent, then leave with its answer', async () => {
    const { actions, row } = queue(container, true);
    await actions.expireOverdue(ORG, NODE, new Date());
    expect(row.payload).toEqual(container.payload);
    await actions.record(
      identity,
      create(ActionUpdateSchema, { actionId: ACTION, state: OperationState.COMPENSATED }),
    );
    expect(row.holdsSecrets).toBe(false);
  });

  it('leave an expired one that its server never ran, whose state does not change', async () => {
    const { actions, row } = queue({ ...container, error: 'action deadline exceeded' }, false);
    await actions.record(
      identity,
      create(ActionUpdateSchema, {
        actionId: ACTION,
        state: OperationState.FAILED,
        error: 'action deadline exceeded',
      }),
    );
    expect(row.holdsSecrets).toBe(false);
  });

  it('stay when a late answer to an action still under way changes nothing', async () => {
    const { actions, row } = queue({ ...container, state: 'running' }, false);
    await actions.record(
      identity,
      create(ActionUpdateSchema, { actionId: ACTION, state: OperationState.FAILED }),
    );
    expect(row.holdsSecrets).toBe(true);
  });
});

describe('AgentActions.record', () => {
  it('refreshes node facts from a successful CollectFacts result, keeping capacity', async () => {
    const { nodes, actions } = setup();
    await actions.record(
      { organizationId: ORG, nodeId: NODE, serial: '01' },
      create(ActionUpdateSchema, {
        actionId: ACTION,
        state: OperationState.SUCCEEDED,
        result: {
          result: {
            case: 'facts',
            value: {
              hostname: 'edge-1',
              architecture: 'arm64',
              cpuCount: 8,
              memoryBytes: 16n << 30n,
            },
          },
        },
      }),
    );
    expect(nodes.nodes[0]?.facts).toEqual({
      hostname: 'edge-1',
      architecture: 'arm64',
      cpu_count: 8,
      memory_bytes: 17_179_869_184,
      disk_bytes: 0,
      disk_free_bytes: 0,
      reserved_cpu_millis: 0,
      reserved_memory_bytes: 0,
    });
  });

  // ADR 0037: the server's private networks choose its organization's range at enrollment, and
  // the control plane never keeps them, a stored CollectFacts result included.
  it("stores a CollectFacts result without the server's private networks", async () => {
    const { applied, actions } = setup();
    const update = create(ActionUpdateSchema, {
      actionId: ACTION,
      state: OperationState.SUCCEEDED,
      result: {
        result: {
          case: 'facts',
          value: { hostname: 'edge-1', cpuCount: 8, privatePrefixes: ['10.0.0.0/16'] },
        },
      },
    });
    await actions.record({ organizationId: ORG, nodeId: NODE, serial: '01' }, update);
    expect(applied).toHaveLength(1);
    expect(applied[0]?.result).toEqual({ facts: { hostname: 'edge-1', cpuCount: 8 } });
    expect(JSON.stringify(applied)).not.toContain('10.0.0.0');
    // The update itself is left whole: only what is stored loses them.
    expect(
      update.result?.result.case === 'facts' && update.result.result.value.privatePrefixes,
    ).toEqual(['10.0.0.0/16']);
  });

  it('ignores facts from an action that did not succeed', async () => {
    const { nodes, actions } = setup();
    await actions.record(
      { organizationId: ORG, nodeId: NODE, serial: '01' },
      create(ActionUpdateSchema, {
        actionId: ACTION,
        state: OperationState.RUNNING,
        result: { result: { case: 'facts', value: { cpuCount: 64 } } },
      }),
    );
    expect(nodes.nodes[0]?.facts).toEqual({ hostname: 'edge-1' });
  });
});

describe('AgentActions.enqueue', () => {
  const NOW = new Date('2026-11-11T10:00:00Z');
  const input = {
    organizationId: ORG,
    nodeId: NODE,
    idempotencyKey: `d:${DEPLOYMENT}:pull`,
    action: { case: 'collectFacts' as const, value: create(CollectFactsSchema, {}) },
    deadline: new Date(NOW.getTime() + 60_000),
    actor: { kind: 'system' as const },
  };

  it('records the deployment that requested the action', async () => {
    const { inserted, actions } = setup();
    await actions.enqueue(
      { ...input, origin: { applicationId: APP, deploymentId: DEPLOYMENT } },
      NOW,
    );
    expect(inserted[0]).toMatchObject({ applicationId: APP, deploymentId: DEPLOYMENT });
  });

  it('locks the node for every admission, and admits an exclusive action only on an idle node', async () => {
    const { inserted, actions, nodes, busy } = setup();
    await actions.enqueue(input, NOW);
    expect(nodes.locked).toHaveLength(1);
    busy.value = true;
    // Another action is unfinished: an ordinary one is still admitted, an exclusive one is not.
    await actions.enqueue({ ...input, idempotencyKey: 'second' }, NOW);
    await expect(
      actions.enqueue({ ...input, idempotencyKey: 'upgrade', exclusive: true }, NOW),
    ).rejects.toMatchObject({ code: 'node_busy' });
    expect(inserted.map((row) => row.idempotencyKey)).toEqual([input.idempotencyKey, 'second']);
    busy.value = false;
    await actions.enqueue({ ...input, idempotencyKey: 'upgrade', exclusive: true }, NOW);
    expect(inserted).toHaveLength(3);
    expect(nodes.locked).toHaveLength(4);
  });

  it("queues nothing new for a suspended organization's servers (ADR 0037, section 7)", async () => {
    const { inserted, actions, suspension } = setup();
    suspension.reason = 'abuse';
    for (const action of [
      input.action,
      { case: 'startContainer' as const, value: create(StartContainerSchema, {}) },
    ])
      await expect(
        actions.enqueue({ ...input, action, idempotencyKey: `new:${action.case}` }, NOW),
      ).rejects.toMatchObject({ code: 'organization_suspended', details: { reason: 'abuse' } });
    expect(inserted).toEqual([]);
    // A deployment under way finishes, and the private network of what runs is kept.
    await actions.enqueue(
      { ...input, origin: { applicationId: APP, deploymentId: DEPLOYMENT } },
      NOW,
    );
    await actions.enqueue(
      {
        ...input,
        idempotencyKey: 'peers',
        action: { case: 'configurePeers', value: create(ConfigurePeersSchema, {}) },
      },
      NOW,
    );
    await actions.enqueue(
      {
        ...input,
        idempotencyKey: 'private-network',
        action: {
          case: 'configurePrivateNetwork',
          value: create(ConfigurePrivateNetworkSchema, {}),
        },
      },
      NOW,
    );
    expect(inserted.map((row) => row.idempotencyKey)).toEqual([
      input.idempotencyKey,
      'peers',
      'private-network',
    ]);
    // Once it ends, new work is queued again.
    suspension.reason = null;
    await actions.enqueue({ ...input, idempotencyKey: 'after' }, NOW);
    expect(inserted).toHaveLength(4);
  });

  it('leaves the origin empty for actions outside a deployment', async () => {
    const { inserted, actions } = setup();
    await actions.enqueue(input, NOW);
    expect(inserted[0]).toMatchObject({ applicationId: null, deploymentId: null });
  });

  it('refuses a malformed origin', async () => {
    const { inserted, actions } = setup();
    for (const origin of [
      { applicationId: "x' OR '1'='1", deploymentId: DEPLOYMENT },
      { applicationId: APP, deploymentId: '../deployments' },
      { applicationId: APP, deploymentId: 'a'.repeat(4096) },
    ])
      await expect(actions.enqueue({ ...input, origin }, NOW)).rejects.toThrow(InvalidInputError);
    expect(inserted).toHaveLength(0);
  });
});

describe('AgentActions.history', () => {
  const entry: AgentActionEntry = {
    id: ACTION,
    nodeId: NODE,
    nodeName: 'edge-1',
    kind: 'pullImage',
    state: 'failed',
    step: '',
    attempts: 0,
    result: { releaseTask: { outputTail: 'DATABASE_URL=postgres://u:p@db' } },
    error: 'stale lease epoch',
    applicationId: APP,
    deploymentId: DEPLOYMENT,
    createdAt: new Date(0),
    updatedAt: new Date(1),
    completedAt: new Date(1),
  };

  it('replaces the raw result and error with their summary', async () => {
    const { history, pages, actions } = setup();
    history.push(entry);
    const views = await actions.history(ORG, APP, undefined, 51);
    const view = views[0];
    expect(pages).toEqual([[ORG, APP, undefined, 51]]);
    expect(view.summary).toEqual({
      outcome: 'refused',
      reason: 'stale_lease_epoch',
      result: null,
    });
    expect(view).not.toHaveProperty('result');
    expect(view).not.toHaveProperty('error');
    expect(JSON.stringify(view)).not.toContain('postgres://');
  });

  it('refuses malformed pages before reading', async () => {
    const { pages, actions } = setup();
    await expect(actions.history(ORG, 'not-a-uuid', undefined, 10)).rejects.toThrow(
      InvalidInputError,
    );
    await expect(actions.history(ORG, APP, "' OR 1=1 --", 10)).rejects.toThrow(InvalidInputError);
    await expect(actions.history(ORG, APP, undefined, 0)).rejects.toThrow(InvalidInputError);
    await expect(actions.history(ORG, APP, undefined, 102)).rejects.toThrow(InvalidInputError);
    expect(pages).toHaveLength(0);
  });
});
