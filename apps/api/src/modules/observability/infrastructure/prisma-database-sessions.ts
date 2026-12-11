import { Injectable } from '@nestjs/common';

import { PrismaService } from '../../../platform/prisma/prisma.service';
import type { DatabaseSessions, IdleSessions } from '../application/ports';

interface Row {
  role: string;
  count: number;
  oldest: number;
}

/** `pg_stat_activity` read by the control plane's own role, in its own database. */
@Injectable()
export class PrismaDatabaseSessions implements DatabaseSessions {
  constructor(private readonly prisma: PrismaService) {}

  async idleBefore(before: Date): Promise<IdleSessions> {
    const rows = await this.prisma.$queryRaw<Row[]>`
      SELECT current_user::text AS role, count(*)::int AS count,
        coalesce(floor(extract(epoch FROM max(now() - backend_start))), 0)::int AS oldest
      FROM pg_stat_activity
      WHERE usename = current_user AND datname = current_database() AND state = 'idle'
        AND backend_start < ${before}`;
    return idle(rows);
  }

  async idle(): Promise<IdleSessions> {
    const rows = await this.prisma.$queryRaw<Row[]>`
      SELECT current_user::text AS role, count(*)::int AS count,
        coalesce(floor(extract(epoch FROM max(now() - state_change))), 0)::int AS oldest
      FROM pg_stat_activity
      WHERE usename = current_user AND datname = current_database() AND state = 'idle'`;
    return idle(rows);
  }
}

function idle(rows: readonly Row[]): IdleSessions {
  const row = rows.at(0);
  return { role: row?.role ?? '', count: row?.count ?? 0, oldestSeconds: row?.oldest ?? 0 };
}
