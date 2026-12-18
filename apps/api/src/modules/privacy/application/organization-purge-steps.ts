import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { createEvent, type DomainEvent, SYSTEM_ACTOR } from '@shipkeep/domain';

import {
  OBSERVABILITY_ERASER,
  type ObservabilityEraser,
} from '../../observability/application/ports';
import { ExternalOperations } from '../../operations/application/external-operations';
import type { ClaimFence, OperationHandler } from '../../operations/application/ports';
import type { ExternalOperation, OperationKind } from '../../operations/domain/external-operation';
import { REGISTRY_STORAGE, type RegistryStorage } from '../../registries/application/ports';

/**
 * The steps of an organization's purge outside PostgreSQL, in order (ADR 0037, section 8). Each is
 * a durable external operation (ADR 0036): recorded before, audited once after, taken up again
 * after a crash. PostgreSQL comes last, once all three completed.
 */
export const PURGE_STEPS = [
  'organization_registry_purge',
  'organization_metrics_purge',
  'organization_logs_purge',
] as const satisfies readonly OperationKind[];
export type PurgeStep = (typeof PURGE_STEPS)[number];

/** A step names the deletion it belongs to: a deletion asked again starts its steps again. */
export interface PurgeStepIntent {
  readonly requestedAt: string;
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** Catalog pages read at once. */
const CATALOG_PAGE = 100;
/** The most repositories one organization's purge reads: retention keeps far fewer. */
const MAX_REPOSITORIES = 100_000;

function stepIntent(value: unknown): PurgeStepIntent | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { requestedAt } = value as Record<string, unknown>;
  return typeof requestedAt === 'string' && ISO_TIME.test(requestedAt)
    ? { requestedAt }
    : undefined;
}

const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function stepEvent(
  type: 'organization.purge_step_completed' | 'organization.purge_step_unverified',
  operation: ExternalOperation,
  step: string,
  payload: Record<string, unknown>,
  now: Date,
): DomainEvent {
  return createEvent({
    type,
    organizationId: operation.organizationId,
    actor: SYSTEM_ACTOR,
    target: { type: 'organization', id: operation.organizationId },
    payload: { step, operationId: operation.id, ...payload },
    occurredAt: now,
  });
}

/** Every tag of `<organization id>/…` in the installation's registry (ADR 0030). */
export interface RegistryPurged {
  readonly repositories: number;
  readonly tags: number;
}

/**
 * Deletes every tag of the organization's repositories; the registry's nightly collection frees
 * their layers (ADR 0030). A tag gone already counts for nothing: a step that resumes finds what
 * an earlier attempt deleted.
 */
export class RegistryPurgeStep implements OperationHandler<PurgeStepIntent, RegistryPurged> {
  readonly releaseOnFailure = true;

  constructor(private readonly registry: RegistryStorage) {}

  intent(value: unknown): PurgeStepIntent | undefined {
    return stepIntent(value);
  }

  result(value: unknown): RegistryPurged | undefined {
    if (typeof value !== 'object' || value === null) return undefined;
    const { repositories, tags } = value as Record<string, unknown>;
    return count(repositories) && count(tags) ? { repositories, tags } : undefined;
  }

  async apply(
    operation: ExternalOperation<PurgeStepIntent, RegistryPurged>,
    fence: ClaimFence,
  ): Promise<RegistryPurged> {
    const prefix = `${operation.organizationId}/`;
    // The catalog is in name order, and the organization's repositories come right after its id.
    let last: string = operation.organizationId;
    let repositories = 0;
    let tags = 0;
    while (repositories < MAX_REPOSITORIES) {
      if (!fence.inTime()) throw new Error('the purge step ran out of time');
      const page = await this.registry.repositories(last, CATALOG_PAGE);
      const mine = page.filter((name) => name.startsWith(prefix));
      for (const repository of mine) {
        repositories++;
        for (const tag of await this.registry.tags(repository, fence))
          if (await this.registry.deleteTag(repository, tag, fence)) tags++;
      }
      const next = page.at(-1);
      // Past the organization's names, or at the catalog's end.
      if (next === undefined || next === last || mine.length < page.length) break;
      last = next;
    }
    return { repositories, tags };
  }

  completed(
    operation: ExternalOperation<PurgeStepIntent, RegistryPurged>,
    result: RegistryPurged,
    now: Date,
  ): DomainEvent[] {
    return [
      stepEvent('organization.purge_step_completed', operation, 'registry', { ...result }, now),
    ];
  }

  unverified(
    operation: ExternalOperation<PurgeStepIntent, RegistryPurged>,
    now: Date,
  ): DomainEvent[] {
    return [stepEvent('organization.purge_step_unverified', operation, 'registry', {}, now)];
  }
}

/** What a metrics or logs step found: deleted, or no store configured to delete from. */
export interface StorePurged {
  readonly outcome: 'deleted' | 'not_configured';
}

function storeResult(value: unknown): StorePurged | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { outcome } = value as Record<string, unknown>;
  return outcome === 'deleted' || outcome === 'not_configured' ? { outcome } : undefined;
}

/** The organization's metric series, by their `organization_id` label (ADR 0024). */
export class MetricsPurgeStep implements OperationHandler<PurgeStepIntent, StorePurged> {
  readonly releaseOnFailure = true;

  constructor(private readonly eraser: ObservabilityEraser) {}

  intent(value: unknown): PurgeStepIntent | undefined {
    return stepIntent(value);
  }

  result(value: unknown): StorePurged | undefined {
    return storeResult(value);
  }

  async apply(
    operation: ExternalOperation<PurgeStepIntent, StorePurged>,
    fence: ClaimFence,
  ): Promise<StorePurged> {
    if (!fence.inTime()) throw new Error('the purge step ran out of time');
    return { outcome: await this.eraser.deleteMetrics(operation.organizationId, fence.signal) };
  }

  completed(
    operation: ExternalOperation<PurgeStepIntent, StorePurged>,
    result: StorePurged,
    now: Date,
  ): DomainEvent[] {
    return [
      stepEvent('organization.purge_step_completed', operation, 'metrics', { ...result }, now),
    ];
  }

  unverified(operation: ExternalOperation<PurgeStepIntent, StorePurged>, now: Date): DomainEvent[] {
    return [stepEvent('organization.purge_step_unverified', operation, 'metrics', {}, now)];
  }
}

/**
 * The organization's log lines, by their `org` field (ADR 0029). VictoriaLogs deletes them as a
 * task of its own: while it runs, the step fails and is taken up again later; it completes once no
 * line of the organization is left.
 */
export class LogsPurgeStep implements OperationHandler<PurgeStepIntent, StorePurged> {
  readonly releaseOnFailure = true;

  constructor(private readonly eraser: ObservabilityEraser) {}

  intent(value: unknown): PurgeStepIntent | undefined {
    return stepIntent(value);
  }

  result(value: unknown): StorePurged | undefined {
    return storeResult(value);
  }

  async apply(
    operation: ExternalOperation<PurgeStepIntent, StorePurged>,
    fence: ClaimFence,
  ): Promise<StorePurged> {
    if (!fence.inTime()) throw new Error('the purge step ran out of time');
    const outcome = await this.eraser.deleteLogs(operation.organizationId, fence.signal);
    if (outcome === 'running') throw new Error('the deletion of the logs is still running');
    return { outcome };
  }

  completed(
    operation: ExternalOperation<PurgeStepIntent, StorePurged>,
    result: StorePurged,
    now: Date,
  ): DomainEvent[] {
    return [stepEvent('organization.purge_step_completed', operation, 'logs', { ...result }, now)];
  }

  unverified(operation: ExternalOperation<PurgeStepIntent, StorePurged>, now: Date): DomainEvent[] {
    return [stepEvent('organization.purge_step_unverified', operation, 'logs', {}, now)];
  }
}

/** Registers the steps' handlers with the durable operations. */
@Injectable()
export class OrganizationPurgeSteps implements OnModuleInit {
  constructor(
    @Inject(REGISTRY_STORAGE) private readonly registry: RegistryStorage,
    @Inject(OBSERVABILITY_ERASER) private readonly eraser: ObservabilityEraser,
    private readonly operations: ExternalOperations,
  ) {}

  onModuleInit(): void {
    this.operations.register('organization_registry_purge', new RegistryPurgeStep(this.registry));
    this.operations.register('organization_metrics_purge', new MetricsPurgeStep(this.eraser));
    this.operations.register('organization_logs_purge', new LogsPurgeStep(this.eraser));
  }
}
