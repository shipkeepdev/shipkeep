import { createHash } from 'node:crypto';

import { create } from '@bufbuild/protobuf';
import {
  type ActionRequest,
  type ActionResult,
  ActionUpdateSchema,
  ActionResult_TransferResultSchema,
  HealthCheckResultSchema,
  OperationState,
  RestartPolicy_Mode,
} from '@shipkeep/proto-ts';

import { AgentActions } from '../modules/fleet/application/agent-actions';

import type { TenantHttpFixture } from './tenant-http';

type Action = ActionRequest['action'];
interface Container {
  running: boolean;
  readonly volume: string;
  /** The names it answers to on its environment's network. */
  readonly names: readonly string[];
  logins: readonly string[];
}
/** What a volume holds: nothing, an engine's empty database, or the text a test gave it. */
const NOTHING = '';
const EMPTY = 'an empty database';
const PART = 'part of a backup';
const NOT_SCRATCH =
  'a scratch volume is for restore tests alone, and no other goes without a confirmation';

/**
 * Servers in memory that do what a control plane asks of them about databases, as the agent does:
 * containers, the volumes they mount, and what those hold. Two engines on one volume, which would
 * corrupt it, fail the test at once.
 */
export class MemoryServers {
  readonly containers = new Map<string, Map<string, Container>>();
  readonly volumes = new Map<string, Map<string, string>>();
  /** Those of restore tests, by server and name. */
  private readonly scratch = new Set<string>();
  /** The tables of what a restore brings, as its server counts them. */
  tables: number | undefined = 12;
  /** Every action done or refused, in order. */
  readonly asked: { readonly nodeId: string; readonly key: string; readonly action: Action }[] = [];
  /** As the agent's journal: an action that is sent twice is done once, and answered the same. */
  private readonly answers = new Map<string, string | undefined>();
  /** Those that hear nothing. */
  readonly away = new Set<string>();
  /** In place of doing an action: what its server answers. */
  refuse: (action: Action, key: string, nodeId: string) => string | undefined = () => undefined;

  /** Why a restore ends once part of the backup is there, where nothing undoes it (MySQL, MariaDB). */
  stopsHalfway: string | undefined;

  constructor(
    private readonly fixture: TenantHttpFixture,
    private readonly clock: () => Date,
    /** What a restore brings. */
    private readonly backup: string,
  ) {}

  /** Answers what a server was sent. */
  async serve(nodeId: string): Promise<void> {
    if (this.away.has(nodeId)) return;
    const identity = { organizationId: this.fixture.organizationId, nodeId, serial: '' };
    const actions = this.fixture.app.get(AgentActions);
    for (const request of await actions.deliverable(identity, new Set(), this.clock())) {
      const { action, actionId, idempotencyKey: key } = request;
      if (!this.answers.has(actionId)) {
        this.answers.set(actionId, this.refuse(action, key, nodeId) ?? this.apply(action, nodeId));
        this.asked.push({ nodeId, key, action });
      }
      const error = this.answers.get(actionId);
      await actions.record(
        identity,
        create(ActionUpdateSchema, {
          actionId,
          state: error === undefined ? OperationState.SUCCEEDED : OperationState.COMPENSATED,
          ...(error === undefined ? { result: { result: this.answer(action) } } : { error }),
        }),
        this.clock(),
      );
    }
  }

  /** What each running container that answers to `name` serves, on any server. */
  serving(name: string): { readonly nodeId: string; readonly holds: string }[] {
    return [...this.containers].flatMap(([nodeId, containers]) =>
      [...containers.values()]
        .filter(({ running, names }) => running && names.includes(name))
        .map(({ volume }) => ({ nodeId, holds: this.held(nodeId).get(volume) ?? NOTHING })),
    );
  }

  private on(nodeId: string): Map<string, Container> {
    const containers = this.containers.get(nodeId) ?? new Map<string, Container>();
    this.containers.set(nodeId, containers);
    return containers;
  }
  held(nodeId: string): Map<string, string> {
    const volumes = this.volumes.get(nodeId) ?? new Map<string, string>();
    this.volumes.set(nodeId, volumes);
    return volumes;
  }

  /** Does it, or says why not in the agent's words. */
  private apply(action: Action, nodeId: string): string | undefined {
    const containers = this.on(nodeId);
    const volumes = this.held(nodeId);
    switch (action.case) {
      case 'ensureVolume': {
        const { name, mustExist, scratch } = action.value;
        const marked = this.scratch.has(`${nodeId} ${name}`);
        if (volumes.has(name)) return marked === scratch ? undefined : NOT_SCRATCH;
        if (mustExist) return 'the volume is not on the server any more';
        volumes.set(name, NOTHING);
        if (scratch) this.scratch.add(`${nodeId} ${name}`);
        return undefined;
      }
      case 'removeVolume': {
        const { name, confirmationToken } = action.value;
        const marked = this.scratch.has(`${nodeId} ${name}`);
        if (!confirmationToken && volumes.has(name) && !marked) return NOT_SCRATCH;
        if ([...containers.values()].some(({ volume }) => volume === name))
          return 'a container on the server still uses the volume';
        volumes.delete(name);
        this.scratch.delete(`${nodeId} ${name}`);
        return undefined;
      }
      case 'stopContainer': {
        const container = containers.get(named(containers, action.value.containerId));
        if (container) container.running = false;
        return undefined;
      }
      case 'removeContainer':
        if (containers.get(named(containers, action.value.containerId))?.running)
          return 'action failed';
        containers.delete(named(containers, action.value.containerId));
        return undefined;
      case 'createContainer': {
        const { name, mounts, networkAliases, scratch, network, ports, restartPolicy } =
          action.value.spec ?? {};
        if (!name) throw new Error('a container without a name');
        const apart =
          !network && !ports?.length && restartPolicy?.mode === RestartPolicy_Mode.NEVER;
        if (scratch && !apart) return 'invalid action input';
        if (containers.has(name)) return 'a container with this name already exists on the server';
        const source = mounts?.[0]?.source;
        const volume = source?.case === 'volumeName' ? source.value : '';
        // An application's may have none.
        if (volume && !volumes.has(volume))
          throw new Error(`${name} mounts a volume that does not exist`);
        if (volume && this.scratch.has(`${nodeId} ${volume}`) !== scratch) return NOT_SCRATCH;
        containers.set(name, { running: false, volume, names: networkAliases ?? [], logins: [] });
        return undefined;
      }
      case 'startContainer': {
        const container = containers.get(named(containers, action.value.containerId));
        if (!container) return 'action failed';
        for (const other of containers.values())
          if (
            container.volume &&
            other !== container &&
            other.running &&
            other.volume === container.volume
          )
            throw new Error(`two engines on ${container.volume}`);
        container.running = true;
        if (volumes.get(container.volume) === NOTHING) volumes.set(container.volume, EMPTY);
        return undefined;
      }
      case 'configureDatabase': {
        const container = containers.get(named(containers, action.value.containerId));
        if (!container?.running) return 'the database does not accept connections';
        container.logins = action.value.logins.map(({ name }) => name);
        return undefined;
      }
      case 'restoreDatabase': {
        const container = containers.get(named(containers, action.value.containerId));
        if (!container?.running || !container.logins.length) throw new Error('restored too early');
        if (volumes.get(container.volume) !== EMPTY) return 'the database already holds something';
        volumes.set(container.volume, this.stopsHalfway ? PART : this.backup);
        return this.stopsHalfway;
      }
      default:
        return undefined;
    }
  }

  /** What the agent answers beside its success, where a deployment or a restore test reads it. */
  private answer({ case: kind, value }: Action): ActionResult['result'] {
    if (kind === 'healthCheck')
      return { case: 'healthCheck', value: create(HealthCheckResultSchema, { healthy: true }) };
    if (kind === 'createContainer')
      return { case: 'containerId', value: idOf(value.spec?.name ?? '') };
    if (kind === 'restoreDatabase') {
      const { tables } = this;
      const value = create(
        ActionResult_TransferResultSchema,
        tables === undefined ? {} : { tables },
      );
      return { case: 'transfer', value };
    }
    return { case: undefined };
  }
}

const idOf = (name: string) => createHash('sha256').update(name).digest('hex');
/** The name of a container, which an action gives by its name or its id. */
function named(containers: ReadonlyMap<string, unknown>, reference: string): string {
  return [...containers.keys()].find((name) => idOf(name) === reference) ?? reference;
}
