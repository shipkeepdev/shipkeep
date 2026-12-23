import { createHash } from 'node:crypto';

import { setTimeout as sleep } from 'node:timers/promises';

import { Inject, Injectable, Logger } from '@nestjs/common';
import { MAX_CONFIG_BYTES, parseShipkeepConfig } from '@shipkeep/config-schema';
import {
  ConflictError,
  type DiffLine,
  InvalidInputError,
  isDomainError,
  lineDiff,
  NotFoundError,
  type Permission,
} from '@shipkeep/domain';

import { CONTROL_PLANE_HOST } from '../../../platform/config/control-plane-host';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import type { DurableReplay } from '../../identity/application/durable-replay';
import type { ResourceSecurityContext as SecurityContext } from '../../identity/application/resource-security-context';
import { ExternalOperations } from '../../operations/application/external-operations';
import { OperationInProgress } from '../../operations/application/ports';
import type { ExternalOperation } from '../../operations/domain/external-operation';
import { TenantAccess } from '../../organizations/application/tenant-access';
import {
  type Application,
  type ApplicationRepository,
  type ApplicationTarget,
  applicationConfig,
  assertBackupTarget,
  assertDomainsAvailable,
  assertSameName,
  backsUpVolumes,
  canonicalJson,
} from '../domain/application';
import { configChangeResult, type ConfigChangeIntent } from '../domain/config-change';
import {
  configFileChanged,
  ConfigWriteUnverifiedError,
  ConfigWrittenUnrecordedError,
  rewriteConfigFile,
} from '../domain/config-file';

import { ConfigChangeOperation, sameFile } from './config-change-operation';

import {
  APPLICATION_STORE,
  APPLICATION_TRANSACTION,
  type ApplicationStore,
  type ApplicationTransaction,
  type GitWriteMode,
  REPOSITORY_SOURCE,
  type RepositoryConfigFile,
  type RepositoryLocation,
  type RepositorySource,
  type WrittenConfigChange,
} from './ports';

/** A Git application's shipkeep.yml as its repository holds it now (#214). */
export interface RepositoryConfigView extends RepositoryConfigFile {
  readonly branch: string;
  readonly configPath: string;
  /** The commit the application's configuration was last read from. */
  readonly appliedCommitSha: string;
  /** Whether the file is a valid configuration for this application. */
  readonly valid: boolean;
  /** Whether the application's configuration is the file's: false is drift. */
  readonly applied: boolean;
}

/** What a change would write, before it is written (#214). */
export interface RepositoryConfigPreview extends RepositoryConfigFile {
  readonly branch: string;
  readonly configPath: string;
  /** The file's text with the change. */
  readonly changedText: string;
  readonly diff: readonly DiffLine[];
  /** How writing it goes: a pull request, or a commit on the branch (`gitWriteMode`). */
  readonly writeMode: GitWriteMode;
}

/** How long a request waits for the attempt another request has under way on its change. */
const WAIT_MS = 15_000;

/**
 * The shipkeep.yml of a Git application, read in its repository and changed from the interface
 * (#214, ADR 0031): the file is the source of truth, so a change is a pull request or a commit,
 * never an edit of the stored configuration. Reading needs `environment.read`; a change needs
 * `deploy.run`, like an image application's. GitHub is asked outside any transaction, and a change
 * is a durable external operation (ADR 0036): recorded, written, then audited once.
 */
@Injectable()
export class RepositoryConfigs {
  private readonly logger = new Logger(RepositoryConfigs.name);

  constructor(
    @Inject(APPLICATION_STORE) private readonly store: ApplicationStore,
    @Inject(APPLICATION_TRANSACTION) private readonly transaction: ApplicationTransaction,
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    @Inject(CONTROL_PLANE_HOST) private readonly controlPlaneHost: string,
    @Inject(REPOSITORY_SOURCE) private readonly repositories: RepositorySource,
    private readonly operations: ExternalOperations,
    private readonly changes: ConfigChangeOperation,
  ) {}

  /** How long, and by what clock, a request waits for another's attempt; tests set their own. */
  private waiting = {
    ms: WAIT_MS,
    now: () => Date.now(),
    sleep: (ms: number): Promise<unknown> => sleep(ms),
  };

  /** The file at the branch's head, and whether the application runs what it holds. */
  async view(
    context: SecurityContext,
    target: ApplicationTarget,
    applicationId: string,
  ): Promise<RepositoryConfigView> {
    const application = await this.gitApplication(
      context,
      'environment.read',
      target,
      applicationId,
    );
    const { repository } = application;
    const file = await this.repositories.readForChange(target.organizationId, location(repository));
    let valid = false;
    let applied = false;
    const parsed = parseShipkeepConfig(file.text);
    if (parsed.ok)
      try {
        const config = applicationConfig(parsed.config, 'git');
        // What a change of it would be refused for makes it invalid here too.
        assertDomainsAvailable(config.config, [this.controlPlaneHost]);
        valid = config.name === application.name;
        applied = valid && canonicalJson(config.config) === canonicalJson(application.config);
      } catch {
        valid = false;
      }
    return {
      ...file,
      branch: repository.branch,
      configPath: repository.configPath,
      appliedCommitSha: repository.commitSha,
      valid,
      applied,
    };
  }

  /**
   * What `document` would change in the file, read with `blobSha`: its text and its lines. A file
   * changed since answers `config_file_changed`, and the change is reviewed again.
   */
  async preview(
    context: SecurityContext,
    target: ApplicationTarget,
    applicationId: string,
    document: Record<string, unknown>,
    blobSha: string,
  ): Promise<RepositoryConfigPreview> {
    const config = applicationConfig(document, 'git');
    assertDomainsAvailable(config.config, [this.controlPlaneHost]);
    const application = await this.gitApplication(context, 'deploy.run', target, applicationId);
    assertSameName(application, config);
    const writeMode = await this.transaction.runTenant(target.organizationId, () =>
      this.store.writeMode(target),
    );
    const { repository } = application;
    const file = await this.repositories.readForChange(target.organizationId, location(repository));
    if (file.blobSha !== blobSha) throw configFileChanged();
    const changedText = writableText(file.text, document);
    return {
      writeMode,
      ...file,
      branch: repository.branch,
      configPath: repository.configPath,
      changedText,
      diff: lineDiff(file.text, changedText),
    };
  }

  /**
   * Writes a change of the file (#214): a pull request, or a commit when the project says so
   * (`gitWriteMode`); a commit a protected branch refuses becomes a pull request. Nothing changes
   * in Shipkeep until the branch receives it: the push applies it, like any other. A change that
   * leaves the file as it is answers `config_unchanged`, one made against another text
   * `config_file_changed`.
   *
   * The change is a durable operation (ADR 0036, #600): recorded with who asked in one short
   * transaction, written to GitHub outside any, then audited as `application.config_written` in
   * the transaction that completes it. If that cannot happen now, the answer is
   * `config_written_unrecorded`, and recovery finishes it without the user. With an
   * `Idempotency-Key`, the key is bound to the operation: a retry answers its result, and writes
   * nothing again.
   */
  async change(
    context: SecurityContext,
    target: ApplicationTarget,
    applicationId: string,
    document: Record<string, unknown>,
    blobSha: string,
    replay?: DurableReplay,
    now = new Date(),
  ): Promise<WrittenConfigChange> {
    const config = applicationConfig(document, 'git');
    assertDomainsAvailable(config.config, [this.controlPlaneHost]);
    const application = await this.gitApplication(context, 'deploy.run', target, applicationId);
    assertSameName(application, config);
    const organizationId = target.organizationId;
    const key = replay ? { key: replay.key, request: replay.request } : undefined;
    // A retry finds what the first request recorded: GitHub is neither read nor written again.
    const earlier = key ? await this.operations.keyed(organizationId, key) : undefined;
    if (earlier && replay) {
      replay.replayed = true;
      return this.finish(context, target, earlier);
    }
    const mode = await this.transaction.runTenant(organizationId, async () => {
      if (backsUpVolumes(config.config))
        assertBackupTarget(config.config, await this.store.hasBackupTarget(organizationId));
      return this.store.writeMode(target);
    });
    const { repository } = application;
    const where = location(repository);
    const changeId = configChangeId(where, blobSha, document);
    const file = await this.repositories.readForChange(organizationId, where);
    if (file.blobSha !== blobSha) {
      // The branch moved on since the change was made: by this very change, when an earlier
      // request wrote it, or by anything else. Only the first is answered, with what was written;
      // the operation that wrote it records it, so nothing is recorded again here.
      const written = await this.repositories.writtenChange(organizationId, where, changeId);
      if (!written) throw configFileChanged();
      // The operation of this very key may have written it meanwhile, its audit still to come:
      // then the answer is that operation's, not GitHub's alone (CodeRabbit on #704).
      const bound = key ? await this.operations.keyed(organizationId, key) : undefined;
      if (bound && replay) {
        replay.replayed = true;
        return this.finish(context, target, bound);
      }
      await this.recheck(context, target);
      return written;
    }
    const text = writableText(file.text, document);
    if (text === file.text)
      throw new InvalidInputError('config_unchanged', 'This change leaves the file as it is.');
    const intent: ConfigChangeIntent = {
      applicationId: application.id,
      projectId: application.projectId,
      environmentId: application.environmentId,
      name: application.name,
      // Who asked, never how they proved it: no credential is recorded.
      actor: { userId: context.userId, securityVersion: context.securityVersion, ip: context.ip },
      location: where,
      fullName: file.fullName,
      base: file.commitSha,
      changeId,
      blobSha,
      text,
      mode,
    };
    const scope = {
      organizationId,
      projectId: target.projectId,
      environmentId: target.environmentId,
    };
    // One short transaction authorizes again (GitHub was read since), and records the operation
    // with its recovery, bound to the request's key.
    const recorded = await this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, 'deploy.run', scope);
        return this.transaction.runTenant(organizationId, async () => {
          const current = await this.store.find(target, applicationId);
          if (!current?.repository) throw new NotFoundError('application');
          if (!sameFile(current.repository, where)) throw configFileChanged();
          const input = {
            organizationId,
            kind: 'repository_config_change' as const,
            applicationId: application.id,
            intent,
          };
          return key
            ? this.operations.beginOnce(input, key, now)
            : { id: await this.operations.begin(input, now), earlier: false };
        });
      },
      { permission: 'deploy.run', target: scope },
    );
    if (recorded.earlier && replay) replay.replayed = true;
    return this.finish(context, target, recorded.id);
  }

  /**
   * Applies the change if no attempt has, and answers what it wrote once audited. While another
   * attempt holds it, this asks again for a while: that attempt's answer, or the change itself
   * once that attempt lets go. A refusal known to have left GitHub as it was is the answer; any
   * other failure leaves the change to recovery, and answers `config_written_unrecorded`.
   */
  private async finish(
    context: SecurityContext,
    target: ApplicationTarget,
    id: string,
  ): Promise<WrittenConfigChange> {
    const { organizationId } = target;
    const handler = this.changes.handler(context);
    const { ms, now, sleep: pause } = this.waiting;
    const until = now() + ms;
    let operation: ExternalOperation | undefined;
    for (let delay = 50; !operation; delay = Math.min(delay * 2, 1000)) {
      try {
        operation = await this.operations.run(organizationId, id, undefined, handler);
      } catch (error: unknown) {
        // Never past the wait: no sleep beyond it, and no attempt started after it, which could
        // ask GitHub again (CodeRabbit on #704).
        if (error instanceof OperationInProgress) {
          const left = until - now();
          if (left > 0) {
            await pause(Math.min(delay, left));
            if (now() < until) continue;
          }
        }
        if (isDomainError(error) && (await this.stateOf(organizationId, id)) === 'abandoned') {
          await this.recheck(context, target);
          throw error;
        }
        // The audit or GitHub failed, or the outcome is not known yet: recovery finishes it. The
        // error stays out of the log: it may carry the store's or GitHub's details.
        this.logger.warn(
          { organizationId, operationId: id },
          'a configuration change is left to recovery',
        );
        await this.recheck(context, target);
        throw new ConfigWrittenUnrecordedError();
      }
    }
    // Whatever it waited for, or whoever made it, and whatever its outcome: the caller may still
    // know of it now. Recovery and the audit go on regardless (CodeRabbit on #704).
    await this.recheck(context, target);
    const written = configChangeResult(operation.result);
    if (operation.state === 'completed' && written) return written;
    if (operation.state === 'abandoned')
      throw new ConflictError(
        'config_change_not_written',
        'This change was not written: review it against the file as it is now.',
      );
    // Ended with its outcome unknown: nothing will record it any more (CodeRabbit on #704).
    if (operation.state === 'unverified') throw new ConfigWriteUnverifiedError();
    throw new ConfigWrittenUnrecordedError();
  }

  /**
   * Before an answer about a change, in one short transaction under the account's lock: the
   * caller's account, its browser session and `deploy.run` still hold. Nothing outside is asked.
   */
  private async recheck(context: SecurityContext, target: ApplicationTarget): Promise<void> {
    const scope = {
      organizationId: target.organizationId,
      projectId: target.projectId,
      environmentId: target.environmentId,
    };
    await this.accounts.run(
      context,
      async () => {
        await this.accounts.assertSessionLive(context);
        await this.access.require(context.userId, 'deploy.run', scope);
      },
      { permission: 'deploy.run', target: scope },
    );
  }

  private async stateOf(organizationId: string, id: string): Promise<string | undefined> {
    try {
      return (await this.operations.find(organizationId, id)).state;
    } catch {
      return undefined;
    }
  }

  /** A Git application, once the caller's access is checked. */
  private gitApplication(
    context: SecurityContext,
    permission: Exclude<Permission, 'profile.read'>,
    target: ApplicationTarget,
    applicationId: string,
  ): Promise<Application & { readonly repository: ApplicationRepository }> {
    const scope = {
      organizationId: target.organizationId,
      projectId: target.projectId,
      environmentId: target.environmentId,
    };
    return this.accounts.run(
      context,
      async () => {
        await this.access.require(context.userId, permission, scope);
        const found = await this.transaction.runTenant(target.organizationId, () =>
          this.store.find(target, applicationId),
        );
        if (!found) throw new NotFoundError('application');
        const { repository } = found;
        if (!repository)
          throw new ConflictError(
            'application_not_from_repository',
            'This application runs an image: its configuration is edited here, not in a repository.',
          );
        return { ...found, repository };
      },
      { permission, target: scope },
    );
  }
}

/**
 * The file's text with the change, once it reads as a configuration within the size the file may
 * have: comments kept around a longer value can take it over the limit.
 */
export function writableText(text: string, document: Record<string, unknown>): string {
  const changed = rewriteConfigFile(text, document);
  if (new TextEncoder().encode(changed).length > MAX_CONFIG_BYTES)
    throw new InvalidInputError(
      'config_file_too_large',
      `With this change, the file would exceed ${String(MAX_CONFIG_BYTES / 1024)} KiB.`,
    );
  if (!parseShipkeepConfig(changed).ok)
    throw new InvalidInputError(
      'invalid_config_file',
      'This change cannot be written into the file as it is: change it in the repository.',
    );
  return changed;
}

/**
 * The change's own name (#214): the same document asked for against the same file, at the same
 * place, has the same name, whoever sends it and however often.
 */
export function configChangeId(
  where: RepositoryLocation,
  blobSha: string | null,
  document: Record<string, unknown>,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        where.repositoryId,
        where.branch,
        where.configPath,
        blobSha,
        canonicalJson(document),
      ]),
    )
    .digest('hex');
}

export function location(repository: ApplicationRepository): RepositoryLocation {
  return {
    installationId: repository.installationId,
    repositoryId: repository.repositoryId,
    branch: repository.branch,
    configPath: repository.configPath,
  };
}
