import { ModulesContainer, Reflector } from '@nestjs/core';
import { allowsTenantAction } from '@shipkeep/domain';
import { Client } from 'pg';
import { v7 as uuidv7 } from 'uuid';

import { auditLog } from '../../testing/audit-log';
import {
  backupRow,
  databaseRow,
  insertRow,
  volumeBackup,
  volumeRow,
} from '../../testing/database-rows';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { routeInventory, type RouteRow } from '../../testing/route-inventory';
import { tenantHttpFixture } from '../../testing/tenant-http';
import { tenantActors, tenantPersona, tenantTarget } from '../../testing/tenant-personas';
import { SERVER_PROVIDER_CLIENTS } from '../providers/application/ports';

/**
 * Tenant acceptance checkpoint (PLAN M2.3d4d). Every registered tenant route is called by every
 * fixture actor through the real guards, session checks and PostgreSQL policies. The expected
 * outcome comes from the pure domain policy, which `route-role-matrix.spec.ts` checks against
 * SPEC 7:
 * - an allowed GET answers 200;
 * - an allowed POST with an empty body or invalid resource id answers 400 without writing;
 * - an allowed opening of a server pairing, which needs neither, answers 201;
 * - a denied request answers 404, like a missing resource.
 */
describe('registered tenant routes for every role', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let applicationId: string;
  let deploymentId: string;
  let databaseId: string;
  let backupId: string;
  let volumeId: string;
  let volumeBackupId: string;
  // A real server: its GET routes (metrics) answer 200 only for a server of the organization.
  let nodeId: string;
  let pairingId: string;
  let providerId: string;
  const tokenId = uuidv7();

  beforeAll(async () => {
    // A provider of servers that answers without the network, and sells nothing.
    const hetzner = {
      tryKey: () => Promise.resolve(undefined),
      catalogue: () => Promise.resolve({ currency: 'EUR', places: [], offers: [] }),
      publicKeys: () => Promise.resolve([]),
    };
    fixture = await tenantHttpFixture([{ token: SERVER_PROVIDER_CLIENTS, value: { hetzner } }]);
    nodeId = await enrollTestNode(fixture, {
      facts: {
        hostname: 'edge-matrix.example.com',
        architecture: 'amd64',
        cpu_count: 4,
        memory_bytes: 8 * 2 ** 30,
      },
    });
    const pairing = await fixture
      .post(`/api/v1/organizations/${fixture.organizationId}/server-pairings`, 'owner', {})
      .expect(201);
    pairingId = (pairing.body as { id: string }).id;
    const provider = await fixture
      .post(`/api/v1/organizations/${fixture.organizationId}/server-providers`, 'owner', {
        provider: 'hetzner',
        key: `fake${'A'.repeat(60)}`,
        password: fixture.password.expose(),
      })
      .expect(201);
    providerId = (provider.body as { id: string }).id;
    const database = await fixture
      .post(`${fixture.environment}/databases`, 'owner', {
        name: 'matrix-db',
        engine: 'postgresql',
      })
      .expect(201);
    databaseId = (database.body as { id: string }).id;
    const admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    try {
      const backup = backupRow(databaseRow(fixture, { id: databaseId, name: 'matrix-db' }));
      await insertRow(admin, 'backups', backup);
      backupId = backup.id;
      // A volume that outlived its application, and a backup of it.
      const volume = volumeRow(fixture, nodeId);
      await insertRow(admin, 'volumes', volume);
      volumeId = volume.id;
      const copy = backupRow(volume, volumeBackup(volume));
      await insertRow(admin, 'backups', copy);
      volumeBackupId = copy.id;
    } finally {
      await admin.end();
    }
    const application = await fixture
      .post(`${fixture.environment}/applications`, 'owner', {
        config: {
          version: 1,
          name: 'matrix-app',
          build: { type: 'image', image: 'nginx:alpine' },
          run: { port: 80 },
        },
      })
      .expect(201);
    applicationId = (application.body as { id: string }).id;
    const queued = await fixture
      .post(`${fixture.environment}/applications/${applicationId}/deployments`, 'owner', {})
      .expect(201);
    deploymentId = (queued.body as { deployment: { id: string } }).deployment.id;
  });
  afterAll(async () => {
    await fixture.close();
  });

  function routePath(route: RouteRow, organizationId = fixture.organizationId): string {
    // Deploy/cancel and secret removal accept no body. Invalid non-scope path parameters
    // stop them at validation, after the real tenant guards have authorized the request.
    const path = `/api/v1${route.path}`
      .replace(':organizationId', organizationId)
      .replace(':projectId', fixture.projectId)
      .replace(':environmentId', fixture.environmentId)
      .replace(':membershipId', fixture.actors.member.membershipId)
      // Asking whether a server answers from the internet accepts no body, and would call out.
      .replace(':nodeId', route.path.endsWith('/reachability') ? 'invalid' : nodeId)
      // Refusing a pairing accepts no body.
      .replace(':pairingId', route.method === 'POST' ? 'invalid' : pairingId)
      // Nor does forgetting the key of a provider.
      .replace(':providerId', route.method === 'POST' ? 'invalid' : providerId)
      .replace(':volumeId', route.method === 'POST' ? 'invalid' : volumeId)
      .replace(':applicationId', route.method === 'POST' ? 'invalid' : applicationId)
      .replace(':databaseId', route.method === 'POST' ? 'invalid' : databaseId)
      .replace(':backupId', route.path.includes('/volume') ? volumeBackupId : backupId)
      .replace(':deploymentId', route.method === 'POST' ? 'invalid' : deploymentId)
      // Removing registry credentials accepts no body either: an invalid id stops it at validation.
      .replace(':registryId', 'invalid')
      // Nor does making a backup target the default.
      .replace(':targetId', 'invalid')
      .replace(':orderId', 'invalid')
      .replace(':appId', 'invalid')
      .replace(':name', 'INVALID-NAME')
      .replace(':id', tokenId);
    expect(path, route.path).not.toContain(':');
    return path;
  }

  it('answers each actor as the policy decides, without leaking hidden resources', async () => {
    const ids = {
      organizationId: fixture.organizationId,
      projectId: fixture.projectId,
      environmentId: fixture.environmentId,
    };
    const routes = routeInventory(
      fixture.app.get(ModulesContainer),
      fixture.app.get(Reflector),
    ).filter((route) => route.access?.kind === 'tenant');
    expect(routes.length).toBeGreaterThan(15);
    const auditsBefore = await auditLog().count();
    let opened = 0;
    for (const route of routes) {
      if (route.access?.kind !== 'tenant') continue;
      const path = routePath(route);
      for (const actor of tenantActors) {
        const allowed = allowsTenantAction(
          tenantPersona(actor, ids),
          route.access.permission,
          tenantTarget(route.access.scope, ids),
        );
        // Password-proof routes share a per-account attempt limit; keep each call independent.
        await fixture.prisma.identityThrottle.deleteMany();
        const response =
          route.method === 'GET'
            ? await fixture.get(path, actor)
            : await fixture.post(path, actor, {});
        // An event stream never ends, so these requests stop at its Accept check (406). The
        // fixture's application runs an image: it has no repository file to read or to write (409).
        const allowedStatus = route.path.endsWith('/events')
          ? 406
          : /\/repository-config(?:\/creation)?$/.test(route.path)
            ? 409
            : 200;
        // Opening a pairing takes no body and names no resource: it opens one.
        const opens = allowed && /\/server-pairings$/.test(route.path);
        if (opens) opened += 1;
        const expected = !allowed
          ? 404
          : opens
            ? 201
            : route.method === 'GET'
              ? allowedStatus
              : 400;
        expect(response.status, `${route.method} ${route.path} as ${actor}`).toBe(expected);
      }
    }
    // Neither denied calls nor rejected bodies change state.
    expect(opened).toBeGreaterThan(0);
    expect(await auditLog().count()).toBe(auditsBefore + opened);
  });

  it('hides every tenant route of another organization, even from its owner elsewhere', async () => {
    const routes = routeInventory(
      fixture.app.get(ModulesContainer),
      fixture.app.get(Reflector),
    ).filter((route) => route.access?.kind === 'tenant' && route.method === 'GET');
    for (const route of routes) {
      // The foreign organization has no project or environment of the fixture; mixing ids must
      // never resolve across tenants.
      if (!route.path.includes(':projectId')) continue;
      const path = routePath(route, fixture.foreignId);
      await fixture.prisma.identityThrottle.deleteMany();
      expect((await fixture.get(path, 'owner')).status, route.path).toBe(404);
    }
  });
});
