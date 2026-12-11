import { Injectable } from '@nestjs/common';

import { Prisma } from '../../../platform/prisma/generated/client';

import { PrismaService } from '../../../platform/prisma/prisma.service';
import type { DatabaseSessions, IdleSessions } from '../application/ports';

/** The states of a session that holds a connection slot doing nothing (`pg_stat_activity`). */
const IDLE_STATES = Prisma.join(['idle', 'idle in transaction', 'idle in transaction (aborted)']);

interface Began {
  role: string;
  now: number;
  began: number[] | null;
}

interface Row {
  role: string;
  count: number;
  oldest: number;
}

/** `pg_stat_activity` read by the control plane's own role, in its own database. */
@Injectable()
export class PrismaDatabaseSessions implements DatabaseSessions {
  constructor(private readonly prisma: PrismaService) {}

  async idleBefore(uptimeSeconds: () => number): Promise<IdleSessions> {
    // Sessions older than the uptime read now: a superset, since PostgreSQL's now() comes later.
    const sent = uptimeSeconds();
    const rows = await this.prisma.$queryRaw<Began[]>`
      SELECT current_user::text AS role, extract(epoch FROM now())::float8 AS now,
        array_agg(extract(epoch FROM backend_start)::float8) FILTER (
          WHERE usename = current_user AND datname = current_database()
            AND state IN (${IDLE_STATES})
            AND backend_start < now() - make_interval(secs => ${sent}::float8)) AS began
      FROM pg_stat_activity`;
    // Read once the answer came: now() lies between the two readings, so the process began no
    // earlier than now() minus this one, and a session older than that is not one of its own.
    const answered = uptimeSeconds();
    const row = rows.at(0);
    if (!row) return { role: '', count: 0, oldestSeconds: 0 };
    const cutoff = row.now - answered;
    const left = (row.began ?? []).filter((began) => began < cutoff);
    return {
      role: row.role,
      count: left.length,
      oldestSeconds: left.length > 0 ? Math.floor(row.now - Math.min(...left)) : 0,
    };
  }

  async idle(): Promise<IdleSessions> {
    const rows = await this.prisma.$queryRaw<Row[]>`
      SELECT current_user::text AS role, count(*)::int AS count,
        coalesce(floor(extract(epoch FROM max(now() - state_change))), 0)::int AS oldest
      FROM pg_stat_activity
      WHERE usename = current_user AND datname = current_database() AND state IN (${IDLE_STATES})`;
    return idle(rows);
  }
}

function idle(rows: readonly Row[]): IdleSessions {
  const row = rows.at(0);
  return { role: row?.role ?? '', count: row?.count ?? 0, oldestSeconds: row?.oldest ?? 0 };
}
