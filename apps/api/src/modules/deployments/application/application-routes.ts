import { Inject, Injectable } from '@nestjs/common';
import type { ShipkeepConfig } from '@shipkeep/config-schema';
import { createEvent, SYSTEM_ACTOR } from '@shipkeep/domain';

import { CONTROL_PLANE_HOST } from '../../../platform/config/control-plane-host';
import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { APPLICATION_STORE, type ApplicationStore } from '../../apps/application/ports';
import type { Route } from '../domain/pipeline';
import type { NodeView } from '../domain/placement';
import {
  addressLabel,
  type AutomaticAddress,
  automaticAddress,
  offersAddress,
  serverRoute,
} from '../domain/server-route';

import type { PipelineApplication } from './ports';

/**
 * The route of an application on each server that a placement chose (ADR 0039, section 3): its
 * `domains` and, with `auto_domain`, the address it has there. Runs in the placement's transaction,
 * which holds the placement lock.
 */
@Injectable()
export class ApplicationRoutes {
  constructor(
    @Inject(APPLICATION_STORE)
    private readonly applications: Pick<ApplicationStore, 'addressLabel' | 'claimAutomatic'>,
    private readonly events: DomainEventBus,
    @Inject(CONTROL_PLANE_HOST) private readonly controlPlaneHost: string,
  ) {}

  /**
   * Each node with its route, in order. The addresses that the application had and that none of them
   * gives are let go.
   */
  async on(
    application: PipelineApplication,
    config: ShipkeepConfig,
    nodes: readonly NodeView[],
    now: Date,
  ): Promise<{ readonly node: NodeView; readonly route: Route }[]> {
    const domains = config.domains ?? [];
    const addresses = config.auto_domain
      ? await this.addresses(application, domains, nodes)
      : new Map<string, AutomaticAddress>();
    // Without the field too: the addresses of the previous release go.
    const { mine, claimed } = await this.applications.claimAutomatic(
      application,
      [...new Set([...addresses.values()].map(({ hostname }) => hostname))],
      now,
    );
    if (claimed.length)
      await this.events.publish(
        claimed.map((hostname) =>
          createEvent({
            type: 'domain.assigned',
            organizationId: application.organizationId,
            actor: SYSTEM_ACTOR,
            target: { type: 'application', id: application.id },
            payload: {
              projectId: application.projectId,
              environmentId: application.environmentId,
              applicationId: application.id,
              hostname,
            },
            occurredAt: now,
          }),
        ),
      );
    return nodes.map((node) => {
      const address = addresses.get(node.id);
      // One that another application lists in its `domains` is that application's.
      const given = address && mine.has(address.hostname) ? address : null;
      return { node, route: serverRoute(domains, given) };
    });
  }

  private async addresses(
    application: PipelineApplication,
    domains: readonly string[],
    nodes: readonly NodeView[],
  ): Promise<Map<string, AutomaticAddress>> {
    if (!nodes.some((node) => offersAddress(domains, node))) return new Map();
    const label = await this.applications.addressLabel(application, (taken) =>
      addressLabel(application.name, taken, this.controlPlaneHost),
    );
    return new Map(
      nodes.flatMap((node) => {
        const address = automaticAddress(label, domains, node, this.controlPlaneHost);
        return address ? [[node.id, address] as const] : [];
      }),
    );
  }
}
