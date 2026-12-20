import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { type DomainEvent, isTenantId } from '@shipkeep/domain';
import type { Hello } from '@shipkeep/proto-ts';
import { fromPrisma } from 'pg-boss';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { JobQueue } from '../../../platform/jobs/job-queue';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import { NodeHellos } from '../../fleet/application/node-hellos';
import type { NodeIdentity } from '../../fleet/domain/node-identity';
import { PRIVATE_NETWORK_STORE, type PrivateNetworkStore } from '../application/ports';
import { PrivateNetworkSets } from '../application/private-network-sets';

export const PRIVATE_NETWORK_SETS_QUEUE = 'private-network-sets';

/**
 * What can change the private network sets (ADR 0034): an environment's /27 or a container's
 * address given, a replica or a database that starts, stops or goes, a deployment that moves an application to
 * new replicas, a server that joins or leaves the mesh or whose agent can now take sets, and a
 * server that holds a version above the organization's. A server that reports a new version may
 * free what was released: the sets a run sends change that version, but the run it queues finds
 * the sets unchanged and sends nothing, so it never loops. Never `sets_sent`, which every run
 * that sends publishes.
 */
export const PRIVATE_NETWORK_CHANGES = new Set([
  'environment_subnet.assigned',
  'container_address.assigned',
  'allocation.observed',
  'application.deleted',
  'database.container_removed',
  'database.deleted',
  'database.restore_switching',
  'database.restore_undone',
  'deployment.advanced',
  'deployment.failed',
  'deployment.cancelled',
  'deployment.rolled_back',
  'deployment.restored',
  'fleet.node.removed',
  'fleet.node.wireguard_address_assigned',
  'fleet.node.wireguard_key_changed',
  'fleet.node.agent_version_changed',
  'private_network.version_ahead',
  'fleet.node.private_network_reported',
]);

/** A set its server did not apply: the run sends it again, a few times (PrivateNetworkSets). */
const UNAPPLIED_SET = /^fleet\.action\.(failed|cancelled|compensated|expired)$/;

/** Whether an event can change the sets, or a set must be sent again. */
export function changesTheSets(event: DomainEvent): boolean {
  return (
    PRIVATE_NETWORK_CHANGES.has(event.type) ||
    (UNAPPLIED_SET.test(event.type) && event.payload['kind'] === 'configurePrivateNetwork')
  );
}

/**
 * pg-boss queue of private network set runs, one organization at a time: `stately` keeps at most
 * one queued and one active run per organization, so a burst of changes sends one set, and a run
 * that finds the sets unchanged sends none. A change queues its run in its own transaction, after
 * it takes the organization's lock, which a run takes before it reads anything: as for peer sets,
 * a run that read before the change committed is followed by one that reads after.
 */
@Injectable()
export class PrivateNetworkSetsQueue implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrivateNetworkSetsQueue.name);
  private unsubscribe: (() => void) | undefined;

  constructor(
    private readonly jobs: JobQueue,
    private readonly database: PrismaUnitOfWork,
    private readonly events: DomainEventBus,
    private readonly sets: PrivateNetworkSets,
    private readonly hellos: NodeHellos,
    @Inject(PRIVATE_NETWORK_STORE) private readonly store: PrivateNetworkStore,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.jobs.createQueue(PRIVATE_NETWORK_SETS_QUEUE, {
      policy: 'stately',
      retryLimit: 10,
      retryDelay: 10,
      retryBackoff: true,
      retryDelayMax: 300,
      expireInSeconds: 300,
      retentionSeconds: 7 * 86400,
      deleteAfterSeconds: 86400,
    });
    this.unsubscribe = this.events.subscribe((event) => this.onEvent(event));
    this.hellos.register((identity: NodeIdentity, hello: Hello) =>
      this.sets.hello(identity, hello.privateNetworkVersion),
    );
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
  }

  /** Runs the sets of each organization queued; started by `main.ts`. */
  async start(): Promise<void> {
    await this.jobs.work<unknown>(
      PRIVATE_NETWORK_SETS_QUEUE,
      { batchSize: 1, pollingIntervalSeconds: 2 },
      async (jobs) => {
        for (const job of jobs) {
          const data = job.data as Record<string, unknown> | null;
          const organizationId = data?.['organizationId'];
          if (!isTenantId(organizationId)) continue;
          // A failure is retried by pg-boss; errors may carry driver details, never logged.
          const version = await this.sets.sync(organizationId);
          this.logger.debug(
            { organizationId, version: version.toString() },
            'private network sets checked',
          );
        }
      },
    );
  }

  private async onEvent(event: DomainEvent): Promise<void> {
    const organizationId = event.organizationId;
    if (!organizationId || !changesTheSets(event)) return;
    const inTransaction = this.database.inTransaction();
    if (inTransaction) await this.store.lock(organizationId);
    await this.jobs.send(
      PRIVATE_NETWORK_SETS_QUEUE,
      { organizationId },
      {
        singletonKey: organizationId,
        // Joins the change's transaction when there is one (fixed queue name and schema).
        ...(inTransaction ? { db: fromPrisma(this.database.client) } : {}),
      },
    );
  }
}
