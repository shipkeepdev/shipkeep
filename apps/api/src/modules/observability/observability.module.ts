import { Module } from '@nestjs/common';

import { AppConfig } from '../../platform/config/app-config';
import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { AppsModule } from '../apps/apps.module';
import { FleetModule } from '../fleet/fleet.module';
import { IdentityModule } from '../identity/identity.module';
import { TenantAccessModule } from '../organizations/tenant-access.module';

import { DatabaseSessionsWatch } from './application/database-sessions';
import { MetricsIngest } from './application/metrics-ingest';
import { MetricsQueries } from './application/metrics-queries';
import { LogsIngest } from './application/logs-ingest';
import { LogsQueries } from './application/logs-queries';
import {
  DATABASE_SESSIONS,
  LOGS_STORE,
  METRICS_STORE,
  METRICS_TARGETS,
  METRICS_TRANSACTION,
  OBSERVABILITY_ERASER,
} from './application/ports';
import { PrismaDatabaseSessions } from './infrastructure/prisma-database-sessions';
import { PrismaMetricsTargets } from './infrastructure/prisma-metrics-targets.store';
import { VictoriaEraser } from './infrastructure/victoria-eraser';
import { VictoriaLogsStore } from './infrastructure/victoria-logs.store';
import { VictoriaMetricsStore } from './infrastructure/victoria-metrics.store';
import { LogsController } from './interface/logs.controller';
import { MetricsController } from './interface/metrics.controller';
import { QuotasModule } from '../quotas/quotas.module';

/**
 * Metrics of nodes, containers and routes (ADR 0024, PLAN M6.2), and logs (ADR 0029). Exports the
 * eraser an organization's purge uses (ADR 0037, section 8).
 */
@Module({
  imports: [IdentityModule, TenantAccessModule, FleetModule, AppsModule, QuotasModule],
  controllers: [MetricsController, LogsController],
  providers: [
    MetricsIngest,
    MetricsQueries,
    LogsIngest,
    LogsQueries,
    DatabaseSessionsWatch,
    { provide: DATABASE_SESSIONS, useClass: PrismaDatabaseSessions },
    {
      provide: LOGS_STORE,
      useFactory: (config: AppConfig) => {
        const url = config.get('VICTORIALOGS_URL');
        return url ? new VictoriaLogsStore(url) : null;
      },
      inject: [AppConfig],
    },
    { provide: METRICS_TARGETS, useClass: PrismaMetricsTargets },
    { provide: METRICS_TRANSACTION, useExisting: PrismaUnitOfWork },
    {
      provide: METRICS_STORE,
      useFactory: (config: AppConfig) => {
        const url = config.get('VICTORIAMETRICS_URL');
        return url ? new VictoriaMetricsStore(url) : null;
      },
      inject: [AppConfig],
    },
    {
      provide: OBSERVABILITY_ERASER,
      useFactory: (config: AppConfig) =>
        new VictoriaEraser(config.get('VICTORIAMETRICS_URL'), config.get('VICTORIALOGS_URL')),
      inject: [AppConfig],
    },
  ],
  exports: [OBSERVABILITY_ERASER],
})
export class ObservabilityModule {}
