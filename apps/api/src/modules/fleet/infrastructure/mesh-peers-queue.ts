import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { type DomainEvent, isTenantId } from '@shipkeep/domain';
import { fromPrisma } from 'pg-boss';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { JobQueue } from '../../../platform/jobs/job-queue';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import { MeshPeers } from '../application/mesh-peers';
import { MESH_STORE, type MeshStore } from '../application/ports';

export const MESH_PEERS_QUEUE = 'mesh-peers';

/**
 * What changes the servers of a mesh, or what they are told of one another (ADR 0033), and a
 * server that holds a version above the mesh's. Never `peer_list_version_changed`: the sets a run
 * sends change it, and would queue another run.
 */
export const MESH_CHANGES = new Set([
  'fleet.node.enrolled',
  'fleet.node.removed',
  'fleet.node.wireguard_key_changed',
  'fleet.node.wireguard_address_assigned',
  'fleet.node.public_addresses_changed',
  'fleet.node.peer_list_version_ahead',
  'fleet.node.wireguard_endpoint_seen',
]);

/**
 * pg-boss queue of peer set runs, one organization at a time: `stately` keeps at most one queued
 * and one active run per organization, so a burst of changes sends one set. A change queues its
 * run in its own transaction, after it takes the organization's mesh lock, which a run takes
 * before it reads the mesh's servers. A run that reads them before the change commits therefore
 * holds the lock until it ends: the change's send then finds no queued run and adds one, which
 * sees the change. A send suppressed by a run still queued is covered too, since that run reads
 * the servers only once the change has committed.
 */
@Injectable()
export class MeshPeersQueue implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MeshPeersQueue.name);
  private unsubscribe: (() => void) | undefined;

  constructor(
    private readonly jobs: JobQueue,
    private readonly database: PrismaUnitOfWork,
    private readonly events: DomainEventBus,
    private readonly peers: MeshPeers,
    @Inject(MESH_STORE) private readonly meshes: MeshStore,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.jobs.createQueue(MESH_PEERS_QUEUE, {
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
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
  }

  /** Runs the peer sets of `organizationId` until the queue is drained; started by `main.ts`. */
  async start(): Promise<void> {
    await this.jobs.work<unknown>(
      MESH_PEERS_QUEUE,
      { batchSize: 1, pollingIntervalSeconds: 2 },
      async (jobs) => {
        for (const job of jobs) {
          const data = job.data as Record<string, unknown> | null;
          const organizationId = data?.['organizationId'];
          if (!isTenantId(organizationId)) continue;
          // A failure is retried by pg-boss; errors may carry driver details, never logged.
          await this.peers.sync(organizationId);
          this.logger.debug({ organizationId }, 'peer sets sent');
        }
      },
    );
  }

  private async onEvent(event: DomainEvent): Promise<void> {
    const organizationId = event.organizationId;
    if (!organizationId || !MESH_CHANGES.has(event.type)) return;
    const inTransaction = this.database.inTransaction();
    if (inTransaction) await this.meshes.lock(organizationId);
    await this.jobs.send(
      MESH_PEERS_QUEUE,
      { organizationId },
      {
        singletonKey: organizationId,
        // Joins the change's transaction when there is one (fixed queue name and schema).
        ...(inTransaction ? { db: fromPrisma(this.database.client) } : {}),
      },
    );
  }
}
