import { Inject, Injectable } from '@nestjs/common';
import type { ShipkeepConfig } from '@shipkeep/config-schema';
import type { Secret } from '@shipkeep/domain';

import type { ReferencedDatabases } from '../../deployments/application/ports';
import {
  databaseReferences,
  databasesMissing,
  type ReferencedDatabase,
} from '../../deployments/domain/databases';
import { connectionString, type DatabaseTarget } from '../domain/database';

import {
  DATABASE_LOGINS,
  DATABASE_STORE,
  type DatabaseLoginStore,
  type DatabaseStore,
  type StoredDatabase,
} from './ports';

/** What a deployment needs of the databases its configuration refers to (ADR 0038, section 4). */
@Injectable()
export class DatabaseReferences implements ReferencedDatabases {
  constructor(
    @Inject(DATABASE_STORE) private readonly store: DatabaseStore,
    @Inject(DATABASE_LOGINS) private readonly logins: DatabaseLoginStore,
  ) {}

  async of(environment: DatabaseTarget, config: ShipkeepConfig): Promise<ReferencedDatabase[]> {
    return [...(await this.named(environment, config)).values()].map(({ database, place }) => ({
      name: database.name,
      state: database.state,
      nodeId: place.nodeId,
      serverName: place.nodeName,
      serverRemoved: place.nodeRemoved,
      allocationId: place.allocationId,
    }));
  }

  async connections(
    environment: DatabaseTarget,
    config: ShipkeepConfig,
    zone: string,
  ): Promise<Map<string, Secret>> {
    const found = await this.named(environment, config);
    const connections = new Map<string, Secret>();
    for (const { ref, env } of databaseReferences(config)) {
      const database = found.get(ref)?.database;
      const logins = database
        ? await this.logins.list({ ...database, databaseId: database.id })
        : [];
      const login = logins.find(({ retiredAt }) => retiredAt === null);
      // Deleted since the deployment was placed.
      if (!database || !login) throw databasesMissing([ref]);
      connections.set(env, connectionString(database, zone, login));
    }
    return connections;
  }

  private async named(
    { organizationId, projectId, environmentId }: DatabaseTarget,
    config: ShipkeepConfig,
  ): Promise<Map<string, StoredDatabase>> {
    const names = new Set(databaseReferences(config).map(({ ref }) => ref));
    if (!names.size) return new Map();
    const all = await this.store.list({ organizationId, projectId, environmentId });
    return new Map(
      all.filter(({ database }) => names.has(database.name)).map((one) => [one.database.name, one]),
    );
  }
}
