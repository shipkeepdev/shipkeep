import type { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { insertRow } from './database-rows';
import type { TenantHttpFixture } from './tenant-http';

/** A `shipkeep.yml` that runs an image. */
export const imageConfig = (name: string, declares: object = {}): object => ({
  version: 1,
  name,
  build: { type: 'image', image: `ghcr.io/acme/${name}@sha256:${'c'.repeat(64)}` },
  run: { port: 3000 },
  ...declares,
});

interface ReplicaRow {
  readonly node: string;
  /** What its server last said of it; null before it looked. */
  readonly state: string | null;
  readonly hosts?: readonly string[];
  readonly tls?: string;
  /** What is reserved for it there. */
  readonly memoryBytes?: number;
}
export interface ApplicationRows {
  /** Its id. */
  application(name: string, current: object, environmentId?: string): Promise<string>;
  /** A release with its deployment, `minutes` ago, and its replicas where given. Its id. */
  deployed(
    applicationId: string,
    number: number,
    released: object,
    deployment: { readonly minutes: number } & Readonly<Record<string, unknown>>,
    replicas?: readonly ReplicaRow[],
  ): Promise<string>;
}

/** Applications of the fixture's environment, their releases and their replicas, as rows. */
export function applicationRows(
  fixture: Pick<TenantHttpFixture, 'organizationId' | 'projectId' | 'environmentId'>,
  admin: Client,
): ApplicationRows {
  const organization_id = fixture.organizationId;
  return {
    async application(name, current, environmentId = fixture.environmentId) {
      const id = uuidv7();
      await insertRow(admin, 'applications', {
        id,
        organization_id,
        project_id: fixture.projectId,
        environment_id: environmentId,
        name,
        source: 'image',
        config: current,
        config_sha: 'a'.repeat(64),
        created_at: new Date(),
        updated_at: new Date(),
      });
      return id;
    },

    async deployed(applicationId, number, released, deployment, replicas = []) {
      const { minutes, ...columns } = deployment;
      const at = new Date(Date.now() - minutes * 60_000);
      const [release_id, id] = [uuidv7(), uuidv7()];
      await insertRow(admin, 'releases', {
        id: release_id,
        organization_id,
        application_id: applicationId,
        number,
        image: `ghcr.io/acme/app@sha256:${'c'.repeat(64)}`,
        config: released,
        config_sha: 'a'.repeat(64),
        created_at: at,
      });
      await insertRow(admin, 'deployments', {
        id,
        organization_id,
        application_id: applicationId,
        release_id,
        state: 'succeeded',
        plan_build: false,
        plan_release: false,
        trigger: 'manual',
        started_at: at,
        finished_at: at,
        updated_at: at,
        ...columns,
      });
      for (const [replica, { node, state, ...given }] of replicas.entries()) {
        const { hosts = [], tls = 'auto', memoryBytes = 2 ** 27 } = given;
        const allocation = uuidv7();
        await insertRow(admin, 'allocations', {
          id: allocation,
          organization_id,
          application_id: applicationId,
          release_id,
          node_id: node,
          replica,
          container: `sk-${allocation.slice(-12)}-${String(replica)}`,
          port: 20_000 + Math.floor(Math.random() * 10_000),
          route_hosts: hosts,
          route_tls: tls,
          cpu_millis: 100,
          memory_bytes: memoryBytes,
          state: 'placed',
          created_at: at,
          updated_at: at,
        });
        if (state !== null)
          await insertRow(admin, 'allocation_observations', {
            allocation_id: allocation,
            organization_id,
            state,
            observed_at: new Date(),
          });
      }
      return id;
    },
  };
}
