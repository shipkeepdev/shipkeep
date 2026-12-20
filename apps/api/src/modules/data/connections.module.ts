import { Module } from '@nestjs/common';

import { REFERENCED_DATABASES } from '../deployments/application/ports';

import { DatabaseReferences } from './application/database-references';
import { DATABASE_LOGINS, DATABASE_STORE } from './application/ports';
import { PrismaDatabaseLoginStore } from './infrastructure/prisma-database-login.store';
import { PrismaDatabaseStore } from './infrastructure/prisma-database.store';

/**
 * The stored databases and how applications connect to them. Apart from `DataModule`, which runs
 * databases with what deployments provide: deployments need this half of it.
 */
@Module({
  providers: [
    { provide: DATABASE_STORE, useClass: PrismaDatabaseStore },
    { provide: DATABASE_LOGINS, useClass: PrismaDatabaseLoginStore },
    { provide: REFERENCED_DATABASES, useClass: DatabaseReferences },
  ],
  exports: [DATABASE_STORE, DATABASE_LOGINS, REFERENCED_DATABASES],
})
export class ConnectionsModule {}
