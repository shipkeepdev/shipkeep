import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { createEvent, type DomainEvent, isTenantId, SYSTEM_ACTOR } from '@shipkeep/domain';

import { REGISTRY_STORAGE, type RegistryStorage } from '../../registries/application/ports';
import { ExternalOperations } from '../../operations/application/external-operations';
import type { ClaimFence, OperationHandler } from '../../operations/application/ports';
import {
  type ExternalOperation,
  tagDeletionIntent,
  type TagDeletionIntent,
  tagDeletionResult,
  type TagDeletionResult,
} from '../../operations/domain/external-operation';
import { keptTags } from '../domain/retention';

import {
  DEPLOYMENT_TRANSACTION,
  type DeploymentTransaction,
  RETENTION_STORE,
  type RetentionStore,
} from './ports';

/** Repositories read per page of the registry's catalog, and at most in one run. */
const CATALOG_PAGE = 100;
const MAX_REPOSITORIES = 100_000;
/** An application's repository: `<organization>/<application>` (ADR 0030). */
const APPLICATION_REPOSITORY = /^([0-9a-f-]{36})\/([0-9a-f-]{36})$/;

/**
 * What a tag deletion records beyond the tags: the application, read from its repository, and
 * where it lives, for its audit, which names it even once it is deleted.
 */
type RetentionIntent = TagDeletionIntent & {
  readonly applicationId: string;
  readonly projectId: string;
  readonly environmentId: string;
};

/**
 * Removes from the installation's registry the images no rollback can reach and no deployment
 * needs (ADR 0030): of each application's repository, every manifest that no kept tag names, and
 * the whole repository of an application that no longer exists. Distribution's garbage
 * collection frees their layers afterwards. The tags of an existing application are deleted as a
 * durable external operation (ADR 0036): recorded before, audited once after, even across a crash
 * or an audit outage.
 */
@Injectable()
export class ImageRetention
  implements OnModuleInit, OperationHandler<RetentionIntent, TagDeletionResult>
{
  private readonly logger = new Logger(ImageRetention.name);

  constructor(
    @Inject(REGISTRY_STORAGE) private readonly registry: RegistryStorage,
    @Inject(RETENTION_STORE) private readonly store: RetentionStore,
    @Inject(DEPLOYMENT_TRANSACTION) private readonly transaction: DeploymentTransaction,
    private readonly operations: ExternalOperations,
  ) {}

  onModuleInit(): void {
    this.operations.register('registry_tag_deletion', this);
  }

  /**
   * One pass over the registry; a repository that fails is left for the next one. The clock is
   * read for each repository: a pass over a large registry may last.
   */
  async run(
    clock: () => Date = () => new Date(),
  ): Promise<{ repositories: number; deleted: number }> {
    let last: string | undefined;
    let repositories = 0;
    let deleted = 0;
    while (repositories < MAX_REPOSITORIES) {
      const page = await this.registry.repositories(last, CATALOG_PAGE);
      // The catalog ends with an empty page: a short one may come before the end.
      const next = page.at(-1);
      if (next === undefined || next === last) break;
      for (const repository of page) {
        repositories++;
        try {
          deleted += await this.prune(repository, clock);
        } catch {
          // Errors may carry the registry's or the driver's details: never log them.
          this.logger.warn({ repository }, 'image retention skipped a repository');
        }
      }
      last = next;
    }
    return { repositories, deleted };
  }

  /**
   * Removes the tags no kept release runs. The tags are read before the releases: the release of
   * any tag read exists already, since a release is recorded before its build pushes. Only tags
   * go, never a manifest: one that another tag names stays, even a tag pushed after this read
   * (a build in progress, whose release is kept), and the registry's garbage collection removes
   * the manifests no tag names. A deployment queued after the read is a new release, with a tag of
   * its own, or a rollback to the release before the one that serves, which is kept; the operation
   * computes retention again just before it deletes.
   */
  private async prune(repository: string, clock: () => Date): Promise<number> {
    const named = APPLICATION_REPOSITORY.exec(repository);
    const organizationId = named?.[1];
    const applicationId = named?.[2];
    if (
      !organizationId ||
      !applicationId ||
      !isTenantId(organizationId) ||
      !isTenantId(applicationId)
    )
      return 0;
    const tags = await this.registry.tags(repository);
    if (!tags.length) return 0;
    const application = await this.transaction.runTenant(organizationId, () =>
      this.store.releases(applicationId),
    );
    const kept = keptTags(application?.releases ?? [], repository);
    const candidates = tags.filter((tag) => !kept.has(tag)).sort();
    if (!candidates.length) return 0;
    if (!application) return this.pruneDeleted(repository, candidates);
    const intent: RetentionIntent = {
      repository,
      candidates,
      applicationId,
      projectId: application.projectId,
      environmentId: application.environmentId,
    };
    const id = await this.operations.begin(
      { organizationId, kind: 'registry_tag_deletion', applicationId, intent },
      clock(),
    );
    // Recovery finishes it if this attempt cannot: what it deleted is then audited later.
    let operation: ExternalOperation;
    try {
      operation = await this.operations.run(organizationId, id, clock, this);
    } catch (error: unknown) {
      // Its deletions may be recorded though their audit failed: they count all the same.
      const recorded = tagDeletionResult((await this.operations.find(organizationId, id)).result);
      if (!recorded) throw error;
      this.logger.warn({ repository }, 'image retention left its audit to recovery');
      return recorded.deleted.length;
    }
    return tagDeletionResult(operation.result)?.deleted.length ?? 0;
  }

  /** The tags of an application that no longer exists: nothing is left to audit them to. */
  private async pruneDeleted(repository: string, tags: readonly string[]): Promise<number> {
    let removed = 0;
    for (const tag of tags) {
      try {
        if (await this.registry.deleteTag(repository, tag)) removed++;
      } catch {
        this.logger.warn({ repository }, 'image retention could not remove a tag');
      }
    }
    if (removed)
      this.logger.log(
        { repository, count: removed },
        'removed the images of a deleted application',
      );
    return removed;
  }

  intent(value: unknown): RetentionIntent | undefined {
    const intent = tagDeletionIntent(value);
    if (!intent) return undefined;
    const { projectId, environmentId } = value as Record<string, unknown>;
    const applicationId = APPLICATION_REPOSITORY.exec(intent.repository)?.[2];
    if (!isTenantId(projectId) || !isTenantId(environmentId) || !isTenantId(applicationId))
      return undefined;
    return { ...intent, applicationId, projectId, environmentId };
  }

  result(value: unknown): TagDeletionResult | undefined {
    return tagDeletionResult(value);
  }

  /**
   * Deletes the candidates retention still drops, computed again from the releases as they are
   * now: a tag a rollback or a deployment needs since the intent is kept. Each candidate is
   * reported deleted, kept, absent or failed. A deletion that answers with an error may still have
   * happened, so the registry is read again: a tag it still holds failed, one it no longer holds is
   * absent. A tag deleted by an attempt that crashed reads as absent too. When the registry cannot
   * be read, or the attempt's claim is about to lapse, this throws: the operation stays pending,
   * and the attempt that takes it up finds the tags this one deleted absent. Each deletion goes
   * to the registry under the claim's fence, checked again just before its request is sent.
   */
  async apply(
    operation: ExternalOperation<RetentionIntent, TagDeletionResult>,
    fence: ClaimFence,
  ): Promise<TagDeletionResult> {
    const { repository, candidates } = operation.intent;
    const present = new Set(await this.registry.tags(repository, fence));
    const applicationId = operation.applicationId;
    const application = applicationId
      ? await this.transaction.runTenant(operation.organizationId, () =>
          this.store.releases(applicationId),
        )
      : undefined;
    const keep = keptTags(application?.releases ?? [], repository);
    const deleted: string[] = [];
    const kept: string[] = [];
    const absent: string[] = [];
    const uncertain: string[] = [];
    for (const tag of candidates) {
      if (keep.has(tag)) kept.push(tag);
      else if (!present.has(tag)) absent.push(tag);
      else {
        // No deletion starts that could still be under way once another attempt takes over.
        if (!fence.inTime()) throw new Error('the claim on this operation is about to lapse');
        try {
          if (await this.registry.deleteTag(repository, tag, fence)) deleted.push(tag);
          else absent.push(tag);
        } catch {
          // A deletion its fence stopped was never sent: the attempt stops there, and the one that
          // takes over decides. One tag that fails otherwise does not stop the others.
          if (!fence.inTime()) throw new Error('the claim on this operation is about to lapse');
          uncertain.push(tag);
        }
      }
    }
    const failed: string[] = [];
    if (uncertain.length) {
      const left = new Set(await this.registry.tags(repository, fence));
      for (const tag of uncertain) (left.has(tag) ? failed : absent).push(tag);
    }
    return { deleted, kept, absent, failed };
  }

  completed(
    operation: ExternalOperation<RetentionIntent, TagDeletionResult>,
    result: TagDeletionResult,
    now: Date,
  ): DomainEvent[] {
    return [
      this.event('application.images_pruned', operation, now, {
        tags: result.deleted.join(','),
        count: result.deleted.length,
        ...(result.absent.length ? { absent: result.absent.join(',') } : {}),
        ...(result.kept.length ? { kept: result.kept.join(',') } : {}),
        ...(result.failed.length ? { failed: result.failed.join(',') } : {}),
      }),
    ];
  }

  unverified(
    operation: ExternalOperation<RetentionIntent, TagDeletionResult>,
    now: Date,
  ): DomainEvent[] {
    return [
      this.event('application.images_prune_unverified', operation, now, {
        candidates: operation.intent.candidates.join(','),
      }),
    ];
  }

  private event(
    type: string,
    operation: ExternalOperation<RetentionIntent, TagDeletionResult>,
    now: Date,
    payload: Record<string, string | number>,
  ): DomainEvent {
    // From the intent: the operation's own reference is null once the application is deleted.
    const { applicationId } = operation.intent;
    return createEvent({
      type,
      organizationId: operation.organizationId,
      actor: SYSTEM_ACTOR,
      target: { type: 'application', id: applicationId },
      payload: {
        projectId: operation.intent.projectId,
        environmentId: operation.intent.environmentId,
        applicationId,
        operationId: operation.id,
        ...payload,
      },
      occurredAt: now,
    });
  }
}
