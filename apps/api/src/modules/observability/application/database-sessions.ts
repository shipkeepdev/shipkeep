import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';

import { exposition } from '../domain/metrics';

import {
  DATABASE_SESSIONS,
  type DatabaseSessions,
  type IdleSessions,
  METRICS_STORE,
  type MetricsStore,
} from './ports';

/**
 * How long after it starts the control plane looks for sessions a previous one left (#626). A
 * session drained normally ends within seconds; one that lost its network ends within two
 * minutes, through PostgreSQL's keepalives and `tcp_user_timeout` (#564). Past three minutes, a
 * session from before the start is one those bounds missed.
 */
export const LEFTOVER_CHECK_MS = 3 * 60_000;
/** How often the idle sessions are written to VictoriaMetrics. */
export const IDLE_SAMPLE_MS = 60_000;
/** After a failed read, the leftover check is tried again a minute later, at most this often. */
export const LEFTOVER_TRIES = 10;

/**
 * The control plane's idle sessions in PostgreSQL (#626): once after it starts, those a previous
 * control plane left, logged as a count and an age, never an address; and, every minute, how many
 * there are and how long the oldest has been idle, as metrics, so an alert can catch connection
 * slots leaking before PostgreSQL runs out of them.
 */
@Injectable()
export class DatabaseSessionsWatch implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(DatabaseSessionsWatch.name);
  private check: NodeJS.Timeout | undefined;
  /** Set once the module is destroyed: a read still under way then arms no new try. */
  private stopped = false;
  private sampleUnderWay = false;
  private sampling: NodeJS.Timeout | undefined;

  constructor(
    @Inject(DATABASE_SESSIONS) private readonly sessions: DatabaseSessions,
    @Inject(METRICS_STORE) private readonly metrics: MetricsStore | null,
  ) {}

  onApplicationBootstrap(): void {
    this.checkIn(LEFTOVER_CHECK_MS, LEFTOVER_TRIES);
    if (!this.metrics) return;
    this.sampling = setInterval(() => {
      // A sample still waiting for its read, on a saturated pool, makes the next one skip.
      if (this.sampleUnderWay) return;
      this.sampleUnderWay = true;
      void this.sample()
        .catch(() => undefined)
        .finally(() => (this.sampleUnderWay = false));
    }, IDLE_SAMPLE_MS);
    this.sampling.unref();
  }

  /** Looks for leftovers in `delay`, and again a minute later after a failed read, `tries` times. */
  private checkIn(delay: number, tries: number): void {
    this.check = setTimeout(() => {
      this.leftovers().catch(() => {
        this.logger.warn('idle PostgreSQL sessions not read');
        if (tries > 1 && !this.stopped) this.checkIn(IDLE_SAMPLE_MS, tries - 1);
      });
    }, delay);
    this.check.unref();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    clearTimeout(this.check);
    clearInterval(this.sampling);
  }

  /**
   * The idle sessions of the control plane's role that began before it did, logged when any. They
   * are told apart by name (CONNECTION_NAME), and the process's uptime goes to PostgreSQL, which
   * compares it with its own clock (`performance.now` counts from the process's start).
   */
  async leftovers(uptimeSeconds = performance.now() / 1000): Promise<IdleSessions> {
    const found = await this.sessions.idleBefore(uptimeSeconds);
    if (found.count > 0)
      this.logger.warn(
        { role: found.role, sessions: found.count, oldestSeconds: found.oldestSeconds },
        'idle PostgreSQL sessions of this role began before the control plane started: most likely a previous control plane left them (see "Upgrade" in the installation guide)',
      );
    return found;
  }

  /**
   * Writes how many idle sessions the role has and how long the oldest has been idle. A failure is
   * logged without its text, which may carry driver details, naming the step that failed, and
   * tried again at the next sample.
   */
  async sample(clock: () => Date = () => new Date()): Promise<void> {
    const metrics = this.metrics;
    if (!metrics) return;
    let idle: IdleSessions;
    try {
      idle = await this.sessions.idle();
    } catch {
      this.logger.warn('idle PostgreSQL sessions not read');
      return;
    }
    // Stamped when the read answered, not when it was asked: the pool may have made it wait.
    const at = clock();
    const labels = { role: idle.role };
    try {
      await metrics.write(
        exposition(
          [
            { name: 'shipkeep_postgres_idle_sessions', labels, value: idle.count },
            { name: 'shipkeep_postgres_oldest_idle_seconds', labels, value: idle.oldestSeconds },
          ],
          at,
        ),
      );
    } catch {
      this.logger.warn('idle PostgreSQL sessions not written to VictoriaMetrics');
    }
  }
}
