import type { ObservabilityEraser } from '../application/ports';

import { discard, readBounded } from '../../../platform/http/bounded-read';

const TIMEOUT_MS = 30_000;
/** The active deletion tasks, and a line of logs: small answers. */
const MAX_ANSWER = 1 << 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A failure of a store: its text never travels, the purge only tries again later. */
function unavailable(): Error {
  return new Error('observability store unavailable');
}

/**
 * Deletes an organization's metrics from VictoriaMetrics (`delete_series`, by the
 * `organization_id` label) and its logs from VictoriaLogs (a deletion task by the `org` field,
 * which needs `-delete.enable`), both on the control plane's internal network (ADR 0024, 0029).
 * The organization's id is checked before it goes into a filter.
 */
export class VictoriaEraser implements ObservabilityEraser {
  constructor(
    private readonly metrics: string | undefined,
    private readonly logs: string | undefined,
  ) {}

  async deleteMetrics(
    organizationId: string,
    signal: AbortSignal,
  ): Promise<'deleted' | 'not_configured'> {
    if (!this.metrics) return 'not_configured';
    const url = new URL('/api/v1/admin/tsdb/delete_series', this.metrics);
    url.searchParams.set('match[]', `{organization_id="${checked(organizationId)}"}`);
    const response = await this.send(url, 'POST', signal);
    await discard(response);
    if (!response.ok) throw unavailable();
    return 'deleted';
  }

  async deleteLogs(
    organizationId: string,
    signal: AbortSignal,
  ): Promise<'deleted' | 'running' | 'not_configured'> {
    if (!this.logs) return 'not_configured';
    const filter = `{org="${checked(organizationId)}"}`;
    // A task already deleting them: wait for it.
    const tasks = await this.read(new URL('/delete/active_tasks', this.logs), signal);
    if (activeFor(tasks, organizationId)) return 'running';
    // None left: done, whether this purge's task deleted them or an earlier one.
    const query = new URL('/select/logsql/query', this.logs);
    query.searchParams.set('query', `${filter} | limit 1`);
    query.searchParams.set('limit', '1');
    if (!(await this.read(query, signal)).trim()) return 'deleted';
    const run = new URL('/delete/run_task', this.logs);
    run.searchParams.set('filter', filter);
    const response = await this.send(run, 'POST', signal);
    await discard(response);
    if (!response.ok) throw unavailable();
    return 'running';
  }

  private async read(url: URL, signal: AbortSignal): Promise<string> {
    const response = await this.send(url, 'GET', signal);
    if (!response.ok) {
      await discard(response);
      throw unavailable();
    }
    return readBounded(response, MAX_ANSWER, unavailable);
  }

  private send(url: URL, method: 'GET' | 'POST', signal: AbortSignal): Promise<Response> {
    return fetch(url, {
      method,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    }).catch(() => {
      throw unavailable();
    });
  }
}

function checked(organizationId: string): string {
  if (!UUID.test(organizationId)) throw new Error('not an organization id');
  return organizationId;
}

/** Whether VictoriaLogs' active deletion tasks hold one whose filter names the organization. */
export function activeFor(answer: string, organizationId: string): boolean {
  let tasks: unknown;
  try {
    tasks = JSON.parse(answer || '[]');
  } catch {
    throw unavailable();
  }
  if (!Array.isArray(tasks)) throw unavailable();
  return tasks.some(
    (task: unknown) =>
      typeof task === 'object' &&
      task !== null &&
      typeof (task as { filter?: unknown }).filter === 'string' &&
      (task as { filter: string }).filter.includes(organizationId),
  );
}
