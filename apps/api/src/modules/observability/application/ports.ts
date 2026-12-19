import type { ActionTarget, LogRecord } from '../domain/logs';
import type { ContainerTarget, HostTarget } from '../domain/metrics';

export interface EnvironmentTarget {
  readonly organizationId: string;
  readonly projectId: string;
  readonly environmentId: string;
}

export const METRICS_TARGETS = Symbol('MetricsTargets');
/** The workloads a node runs, from the control plane's records. Runs inside `runTenant`. */
export interface MetricsTargets {
  /**
   * The node's placed allocations among these container names, and the domains among these host
   * names whose application has a placed allocation on the node.
   */
  onNode(
    organizationId: string,
    nodeId: string,
    containers: readonly string[],
    hosts: readonly string[],
  ): Promise<{ containers: ContainerTarget[]; hosts: HostTarget[] }>;
  /**
   * The build and release task actions among these identifiers that the control plane queued on
   * the node for a deployment, with that deployment's application (ADR 0032).
   */
  actionsOnNode(
    organizationId: string,
    nodeId: string,
    actionIds: readonly string[],
  ): Promise<ActionTarget[]>;
  /** Whether the managed database is in this environment (ADR 0038). */
  databaseExists(target: EnvironmentTarget, databaseId: string): Promise<boolean>;
  /** Whether the node belongs to the organization. */
  nodeExists(organizationId: string, nodeId: string): Promise<boolean>;
  /** When a deployment of this application started; undefined when it is not one of its. */
  deploymentStart(applicationId: string, deploymentId: string): Promise<Date | undefined>;
  /**
   * The organization's environments with their project, at most `limit`, in identifier order,
   * after the identifier `after` when given (one page of a keyset walk).
   */
  environments(
    organizationId: string,
    limit: number,
    after?: string,
  ): Promise<readonly { readonly id: string; readonly projectId: string }[]>;
}

/** One series of a query, its points as [unix seconds, value]. */
export interface Series {
  readonly labels: Readonly<Record<string, string>>;
  readonly points: readonly (readonly [number, number])[];
}

export const METRICS_STORE = Symbol('MetricsStore');
/** VictoriaMetrics, or null when none is configured. */
export interface MetricsStore {
  write(exposition: string): Promise<void>;
  queryRange(query: string, start: Date, end: Date, stepSeconds: number): Promise<Series[]>;
  /** The value of a query at one time: each series holds that single point. */
  queryInstant(query: string, at: Date): Promise<Series[]>;
}

export const METRICS_TRANSACTION = Symbol('MetricsTransaction');
export interface MetricsTransaction {
  runTenant<T>(organizationId: string, work: () => Promise<T>): Promise<T>;
}

export const LOGS_STORE = Symbol('LogsStore');
/** VictoriaLogs (ADR 0029), or null when none is configured. */
export interface LogsStore {
  /** Ends early, unwritten, once `signal` aborts. */
  write(records: readonly LogRecord[], signal?: AbortSignal): Promise<void>;
  /** The answer of a LogsQL query, one record per line. */
  query(logsql: string, limit: number): Promise<unknown[]>;
}

export const DATABASE_SESSIONS = Symbol('DatabaseSessions');

/** Idle sessions of the control plane's own role in PostgreSQL: how many, and the oldest's age. */
export interface IdleSessions {
  readonly role: string;
  readonly count: number;
  readonly oldestSeconds: number;
}

/**
 * The control plane's own sessions, as `pg_stat_activity` shows them to its role (#626): another
 * role's sessions do not show their state. Outside any tenant transaction.
 */
export interface DatabaseSessions {
  /**
   * Its role's idle sessions that are not this process's (their `application_name` is not
   * CONNECTION_NAME) and began more than `uptimeSeconds` ago on PostgreSQL's clock. The name keeps
   * this process's own sessions out whatever the clocks do; the age is since they began. Idle in a
   * transaction counts too: a process that died in one leaves its session so.
   */
  idleBefore(uptimeSeconds: number): Promise<IdleSessions>;
  /** All its role's idle sessions; the age is how long the oldest has been idle. */
  idle(): Promise<IdleSessions>;
}

export const OBSERVABILITY_ERASER = Symbol('ObservabilityEraser');
/**
 * Removes an organization's metrics and logs when it is purged (ADR 0037, section 8). Each call is
 * idempotent: a purge that resumes calls it again. A store that is not configured holds nothing.
 */
export interface ObservabilityEraser {
  /** Deletes the organization's series, by their `organization_id` label. */
  deleteMetrics(organizationId: string, signal: AbortSignal): Promise<'deleted' | 'not_configured'>;
  /**
   * Deletes the organization's log lines, by their `org` field. VictoriaLogs deletes as a task of
   * its own: `running` until it has, then `deleted` once no line of the organization is left.
   */
  deleteLogs(
    organizationId: string,
    signal: AbortSignal,
  ): Promise<'deleted' | 'running' | 'not_configured'>;
}
