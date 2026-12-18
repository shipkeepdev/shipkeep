import { Inject, Injectable, Optional } from '@nestjs/common';
import { NotFoundError } from '@shipkeep/domain';

import { APPLICATION_STORE, type ApplicationStore } from '../../apps/application/ports';
import type { ApplicationTarget } from '../../apps/domain/application';
import { AccountMutationAuthority } from '../../identity/application/account-mutation-authority';
import { type ResourceSecurityContext as SecurityContext } from '../../identity/application/resource-security-context';
import { TenantAccess } from '../../organizations/application/tenant-access';
import { LogVolume } from '../../quotas/application/log-volume';
import {
  type ActionOutput,
  distinctLines,
  distinctOutputLines,
  type LogCursor,
  type LogLine,
  logLineOf,
  logsQuery,
  forwardPage,
  type OutputLine,
  outputLineOf,
  outputLogsQuery,
} from '../domain/logs';

import {
  LOGS_STORE,
  type LogsStore,
  METRICS_TARGETS,
  METRICS_TRANSACTION,
  type MetricsTargets,
  type MetricsTransaction,
} from './ports';

export interface LogsAnswer {
  /** False when no log store is configured: no line is kept. */
  readonly kept: boolean;
  /** In the order the search asked: newest first by default. */
  readonly lines: readonly LogLine[];
  /** Reading forward: where the next read goes on, when this answer was full (#602, #666). */
  readonly next?: LogCursor | undefined;
  /**
   * Lines of the period searched that were not kept: the organization had reached its log volume
   * of the day (ADR 0037), from then until that UTC day ended.
   */
  readonly notKept?: { readonly from: Date; readonly until: Date } | undefined;
}

/** How far behind the control plane an agent's clock may be when an action's output is read. */
const CLOCK_MARGIN_MS = 3_600_000;

/** Searches an application's logs (ADR 0029), for a person who may read its environment. */
@Injectable()
export class LogsQueries {
  constructor(
    private readonly accounts: AccountMutationAuthority,
    private readonly access: TenantAccess,
    @Inject(APPLICATION_STORE) private readonly applications: ApplicationStore,
    @Inject(METRICS_TRANSACTION) private readonly transaction: MetricsTransaction,
    @Optional() @Inject(LOGS_STORE) private readonly store: LogsStore | null,
    @Inject(METRICS_TARGETS) private readonly targets: MetricsTargets,
    private readonly volume: LogVolume,
  ) {}

  async search(
    context: SecurityContext,
    target: ApplicationTarget,
    applicationId: string,
    search: {
      text: string;
      stream?: 'stdout' | 'stderr' | undefined;
      instance?: number | undefined;
      from: Date;
      fromExact?: string | undefined;
      to: Date;
      limit: number;
      order?: 'newest' | 'oldest' | undefined;
      key?: string | undefined;
    },
  ): Promise<LogsAnswer> {
    const scope = {
      organizationId: target.organizationId,
      projectId: target.projectId,
      environmentId: target.environmentId,
    };
    // Authorized in a short transaction, read with neither a lock nor a transaction held, then
    // authorized again before any line leaves: a slow store never holds the account's lock, and
    // access lost during the read returns nothing (issue #488).
    const authorize = () =>
      this.accounts.run(
        context,
        async () => {
          await this.access.require(context.userId, 'environment.read', scope);
          return this.transaction.runTenant(target.organizationId, async () => {
            const found = await this.applications.find(target, applicationId);
            if (!found) throw new NotFoundError('application');
            return { found, gap: await this.volume.gap(target.organizationId) };
          });
        },
        { permission: 'environment.read', target: scope },
      );
    const { found, gap } = await authorize();
    const store = this.store;
    if (!store) return { kept: false, lines: [] };
    const notKept = gap && gap.from < search.to && gap.until > search.from ? gap : undefined;
    // A failure of the store is a 503 whose text never names the store's (the store says so).
    const records = await store.query(
      logsQuery({ organizationId: target.organizationId, applicationId: found.id, ...search }),
      search.limit,
    );
    await authorize();
    const linesOf = (kept: readonly unknown[]) =>
      distinctLines(kept.map(logLineOf).filter((line) => line !== undefined));
    if (search.order !== 'oldest') return { kept: true, lines: linesOf(records), notKept };
    const page = forwardPage(records, search.limit);
    return { kept: true, lines: linesOf(page.records), next: page.next, notKept };
  }

  /**
   * One deployment's build or release task output (ADR 0032), oldest first from `from`, or from the
   * start of the deployment. Authorized as a search, with the deployment checked to be the
   * application's.
   */
  async actionOutput(
    context: SecurityContext,
    target: ApplicationTarget,
    applicationId: string,
    deploymentId: string,
    output: ActionOutput,
    search: {
      from?: Date | undefined;
      fromExact?: string | undefined;
      to: Date;
      limit: number;
      key?: string | undefined;
    },
  ): Promise<{ kept: boolean; lines: OutputLine[]; next?: LogCursor | undefined }> {
    const scope = {
      organizationId: target.organizationId,
      projectId: target.projectId,
      environmentId: target.environmentId,
    };
    const authorize = () =>
      this.accounts.run(
        context,
        async () => {
          await this.access.require(context.userId, 'environment.read', scope);
          return this.transaction.runTenant(target.organizationId, async () => {
            const found = await this.applications.find(target, applicationId);
            if (!found) throw new NotFoundError('application');
            const started = await this.targets.deploymentStart(found.id, deploymentId);
            if (!started) throw new NotFoundError('deployment');
            return { application: found, started };
          });
        },
        { permission: 'environment.read', target: scope },
      );
    const { application, started } = await authorize();
    const store = this.store;
    if (!store) return { kept: false, lines: [] };
    // Read with no lock or transaction held, then authorized again before any line leaves (#488).
    const records = await store.query(
      outputLogsQuery({
        organizationId: target.organizationId,
        applicationId: application.id,
        deploymentId,
        output,
        // The agent stamps the lines with its own clock, so an hour before the start keeps them
        // all; the deployment label alone selects them.
        from: search.from ?? new Date(started.getTime() - CLOCK_MARGIN_MS),
        fromExact: search.fromExact,
        to: search.to,
        limit: search.limit,
        key: search.key,
      }),
      search.limit,
    );
    await authorize();
    const page = forwardPage(records, search.limit);
    return {
      kept: true,
      lines: distinctOutputLines(
        page.records
          .map((record) => outputLineOf(record, output))
          .filter((line) => line !== undefined),
      ),
      next: page.next,
    };
  }
}
