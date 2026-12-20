import { Inject, Injectable, Logger } from '@nestjs/common';
import { isDomainError } from '@shipkeep/domain';

import { NodeImages } from '../../fleet/application/node-images';
import { type NodeStatus, observedStatus } from '../../fleet/domain/node';
import { removesImages } from '../../fleet/domain/node-images';
import { unneededImages } from '../domain/server-images';

import {
  DEPLOYMENT_TRANSACTION,
  type DeploymentTransaction,
  IMAGE_NEEDS_STORE,
  type ImageNeedsStore,
  PIPELINE_STORE,
  type PipelineStore,
} from './ports';

/**
 * Removals asked of one server at a time. Its agent does one action after the other, so another
 * deployment waits for those before it: the rest is asked a few minutes later.
 */
const MAX_REMOVALS = 10;

/**
 * Asks the organization's servers to remove the images nothing needs any more (ADR 0030, #217),
 * after a deployment that succeeded. Only images a server was asked to pull are ever named, and its
 * agent still leaves one that a container uses. A server that is away, or whose agent does not know
 * the action, is asked nothing: its images wait for a later run.
 */
@Injectable()
export class ServerImages {
  private readonly logger = new Logger(ServerImages.name);

  constructor(
    private readonly images: NodeImages,
    @Inject(IMAGE_NEEDS_STORE) private readonly needs: ImageNeedsStore,
    @Inject(PIPELINE_STORE) private readonly pipeline: Pick<PipelineStore, 'nodes'>,
    @Inject(DEPLOYMENT_TRANSACTION) private readonly transaction: DeploymentTransaction,
  ) {}

  /** True when a server has more to remove than it was asked to in this run. */
  async clean(organizationId: string, now = new Date()): Promise<boolean> {
    // Read once for every server, so that those with nothing to remove are not locked.
    const servers = await this.transaction.runTenant(organizationId, async () => {
      const ready = (await this.pipeline.nodes(organizationId)).filter(
        (node) =>
          removesImages(node.facts['agent_version']) &&
          observedStatus({ ...node, status: node.status as NodeStatus }, now) === 'ready',
      );
      const unneeded = await this.unneeded(
        organizationId,
        ready.map(({ id }) => id),
        now,
      );
      return [...unneeded.keys()];
    });
    let left = false;
    for (const nodeId of servers) {
      try {
        if (await this.cleanServer(organizationId, nodeId, now)) left = true;
      } catch (error: unknown) {
        // Removed meanwhile, or its organization was suspended, which does nothing new: there is
        // nothing to repair. Anything else is the caller's to run again.
        if (!isDomainError(error)) throw error;
        this.logger.debug({ nodeId, code: error.code }, 'a server was not asked to remove images');
      }
    }
    return left;
  }

  /**
   * With the server's queue held, so that what a deployment needs is either read here or pulled after
   * what is asked here. An agent that runs the two the other way round leaves the image.
   */
  private cleanServer(organizationId: string, nodeId: string, now: Date): Promise<boolean> {
    return this.transaction.runTenant(organizationId, async () => {
      if (!(await this.images.lock(organizationId, nodeId))) return false;
      const unneeded = (await this.unneeded(organizationId, [nodeId], now)).get(nodeId) ?? [];
      for (const reference of unneeded.slice(0, MAX_REMOVALS))
        await this.images.remove(organizationId, nodeId, reference, now);
      return unneeded.length > MAX_REMOVALS;
    });
  }

  /** What each of these servers holds and nothing needs; none for a server without any. */
  private async unneeded(
    organizationId: string,
    nodeIds: readonly string[],
    now: Date,
  ): Promise<Map<string, string[]>> {
    const held = await this.images.held(organizationId, nodeIds, now);
    if (!held.size) return held;
    const digests = new Set(
      [...held.values()].flat().map((reference) => reference.slice(reference.lastIndexOf('@') + 1)),
    );
    const needs = await this.needs.of(organizationId, [...digests]);
    return new Map(
      [...held]
        .map(([nodeId, images]) => [nodeId, unneededImages(images, needs, nodeId)] as const)
        .filter(([, images]) => images.length),
    );
  }
}
