import { Secret } from '@shipkeep/domain';
import { Client } from 'pg';

import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { ApiTokenCommands } from '../identity/application/api-token-commands';
import { auditLog } from '../../testing/audit-log';
import { runningDatabase } from '../../testing/backed-up-database';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';

import { ConfirmationVerifier } from './application/confirmation-verifier';
import { parseConfirmationToken } from './domain/confirmation-token';

/** PLAN M2.5a2: confirmation issuance over HTTP for `node.remove`. */
describe('confirmations over HTTP', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  let nodeId: string;
  const path = () => `${fixture.root}/confirmations`;

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
    nodeId = await enrollTestNode(fixture, {
      facts: { hostname: 'edge-confirm.example.com' },
      ready: false,
    });
  });
  afterAll(async () => {
    await fixture.close();
  });

  it('records the API token that issued a confirmation, not only its user (#348)', async () => {
    const user = await fixture.prisma.user.findUniqueOrThrow({
      where: { id: fixture.actors.admin.id },
    });
    const admin = { ...fixture.owner, userId: user.id, securityVersion: user.securityVersion };
    const grant = await fixture.app.get(ApiTokenCommands).create(
      admin,
      {
        name: 'Fleet cleanup',
        scopes: [
          { permission: 'organization.read', organizationId: fixture.organizationId },
          { permission: 'node.manage', organizationId: fixture.organizationId },
        ],
        expiresAt: new Date(Date.now() + 3600_000),
      },
      fixture.password,
      {},
    );
    const response = await fixture
      .http()
      .post(path())
      .set('Authorization', `Bearer ${grant.token.expose()}`)
      .send({ action: 'node.remove', target: nodeId, name: 'edge-confirm' })
      .expect(201);
    const body = response.body as { id: string; token: string };
    // Still bound to the user behind the token, who will have to use it.
    expect(parseConfirmationToken(body.token)?.claims.sub).toBe(fixture.actors.admin.id);
    const events = await auditLog().findMany({
      where: { action: 'confirmation.issued', targetId: body.id },
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actorKind: 'api_token', actorId: grant.metadata.id });
    // No credential in the record: neither the API token nor the confirmation token.
    expect(JSON.stringify(events)).not.toContain(grant.token.expose());
    expect(JSON.stringify(events)).not.toContain(body.token);
  });

  it('issues a single-use token for the exact node name to organization administrators', async () => {
    const response = await fixture
      .post(path(), 'admin', { action: 'node.remove', target: nodeId, name: 'edge-confirm' })
      .expect(201);
    const body = response.body as { id: string; token: string; expiresAt: string };
    const parsed = parseConfirmationToken(body.token);
    expect(parsed?.claims).toMatchObject({
      jti: body.id,
      org: fixture.organizationId,
      action: 'node.remove',
      target: nodeId,
      sub: fixture.actors.admin.id,
    });
    const events = await auditLog().findMany({
      where: { action: 'confirmation.issued', targetId: body.id },
    });
    expect(events.map((event) => [event.actorKind, event.actorId])).toEqual([
      ['user', fixture.actors.admin.id],
    ]);
    expect(JSON.stringify(events)).not.toContain(body.token);

    const request = {
      organizationId: fixture.organizationId,
      action: 'node.remove' as const,
      target: nodeId,
    };
    const consume = () =>
      fixture.app
        .get(PrismaUnitOfWork)
        .runTenant(fixture.organizationId, () =>
          fixture.app
            .get(ConfirmationVerifier)
            .consume(new Secret(body.token), request, fixture.actors.admin.id),
        );
    await expect(consume()).resolves.toBe(body.id);
    await expect(consume()).rejects.toMatchObject({ code: 'confirmation_rejected' });
  });

  it('refuses wrong names, unknown targets and actions, and members without node.manage', async () => {
    const mismatch = await fixture
      .post(path(), 'owner', { action: 'node.remove', target: nodeId, name: 'edge-confirm ' })
      .expect(400);
    expect(mismatch.body).toMatchObject({ code: 'confirmation_name_mismatch' });
    await fixture
      .post(path(), 'owner', {
        action: 'node.remove',
        target: fixture.projectId,
        name: 'edge-confirm',
      })
      .expect(404);
    // `organization.delete` names the organization itself: another target is no organization.
    await fixture
      .post(path(), 'owner', {
        action: 'organization.delete',
        target: nodeId,
        name: 'edge-confirm',
      })
      .expect(404);
    for (const body of [
      { action: 'project.delete', target: nodeId, name: 'edge-confirm' },
      { action: 'account.delete', target: nodeId, name: 'edge-confirm' },
      { action: 'node.remove', target: '../etc/passwd\n', name: 'edge-confirm' },
      { action: 'node.remove', target: nodeId, name: '' },
      { action: 'node.remove', target: nodeId },
    ])
      await fixture.post(path(), 'owner', body).expect(400);
    for (const actor of ['member', 'projectAdmin'] as const)
      await fixture
        .post(path(), actor, { action: 'node.remove', target: nodeId, name: 'edge-confirm' })
        .expect(404);
    await fixture
      .post(path(), 'outsider', { action: 'node.remove', target: nodeId, name: 'edge-confirm' })
      .expect(404);
  });

  it("lets a token of an environment confirm the deletion of that environment's database, and nothing else (#908)", async () => {
    // As the token picker makes it with an environment chosen: no permission of the organization.
    const scoped = (permission: string) => ({
      permission,
      organizationId: fixture.organizationId,
      projectId: fixture.projectId,
      environmentId: fixture.environmentId,
    });
    const created = await fixture
      .post('/api/v1/api-tokens', 'owner', {
        password: fixture.password.expose(),
        name: 'Environment cleanup',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        scopes: ['environment.read', 'database.delete'].map(scoped),
      })
      .expect(201);
    const bearer = `Bearer ${(created.body as { token: string }).token}`;
    const other = await fixture
      .post(`${fixture.project}/environments`, 'owner', { name: 'staging' })
      .expect(201);
    const staging = (other.body as { id: string }).id;
    const admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    let here: string;
    let there: string;
    try {
      here = await runningDatabase(fixture, admin, 'orders-db');
      there = await runningDatabase({ ...fixture, environmentId: staging }, admin, 'billing-db');
    } finally {
      await admin.end();
    }
    const route = (environment: string) =>
      `${fixture.project}/environments/${environment}/confirmations`;
    const ask = (url: string, body: object) =>
      fixture.http().post(url).set('Authorization', bearer).send(body);
    const deletion = { action: 'database.delete', target: here, name: 'orders-db' };

    // The organization's route asks for the organization's `organization.read`: out of reach.
    await ask(path(), deletion).expect(403);
    // The environment's route is in reach, and checks the action's own permission there.
    const issued = await ask(route(fixture.environmentId), deletion).expect(201);
    const token = (issued.body as { token: string }).token;
    expect(parseConfirmationToken(token)?.claims).toMatchObject({
      action: 'database.delete',
      target: here,
    });
    // The same database of another environment, through this environment's route: unknown.
    await ask(route(fixture.environmentId), {
      ...deletion,
      target: there,
      name: 'billing-db',
    }).expect(404);
    // Through its own environment's route: the token does not reach that environment.
    await ask(route(staging), { ...deletion, target: there, name: 'billing-db' }).expect(403);
    // An action of the organization is not one of an environment.
    await ask(route(fixture.environmentId), {
      action: 'node.remove',
      target: nodeId,
      name: 'edge-confirm',
    }).expect(400);
    // A name that is not the database's is refused, as on the organization's route.
    await ask(route(fixture.environmentId), { ...deletion, name: 'orders' }).expect(400);
    // A session reaches the environment's route too.
    await fixture.post(route(fixture.environmentId), 'owner', deletion).expect(201);
  });
});
