import { Module } from '@nestjs/common';

import { IdentityModule } from '../identity/identity.module';

import { OperatorReports } from './application/operator-reports';
import { OperatorSuspensions } from './application/operator-suspensions';
import { OPERATOR_REPORT_STORE, OPERATOR_STORE } from './application/ports';
import { PrismaOperatorReportStore } from './infrastructure/prisma-operator-report.store';
import { PrismaOperatorStore } from './infrastructure/prisma-operator.store';

/**
 * The operator's commands (ADR 0037, section 5): suspensions and reports, run from the control
 * plane's command line on the host (`operator.ts`). No controller: no route reaches them.
 */
@Module({
  imports: [IdentityModule],
  providers: [
    OperatorSuspensions,
    OperatorReports,
    { provide: OPERATOR_STORE, useClass: PrismaOperatorStore },
    { provide: OPERATOR_REPORT_STORE, useClass: PrismaOperatorReportStore },
  ],
})
export class OperatorModule {}
