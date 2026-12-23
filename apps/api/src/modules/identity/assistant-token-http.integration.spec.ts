import type { Permission } from '@shipkeep/domain';

import { auditLog } from '../../testing/audit-log';
import { tenantHttpFixture } from '../../testing/tenant-http';

import { ApiTokenCommands } from './application/api-token-commands';

/** ADR 0040: what a program that was given a token can learn, and what the audit log says of it. */
describe('a token used by an assistant, over HTTP', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
  });
  beforeEach(() => fixture.prisma.identityThrottle.deleteMany());
  afterAll(async () => {
    await fixture.close();
  });

  const issue = async (
    environment: readonly Permission[],
    organization: readonly Permission[] = [],
  ) => {
    const { organizationId, projectId, environmentId } = fixture;
    const { metadata, token } = await fixture.app.get(ApiTokenCommands).create(
      fixture.owner,
      {
        name: 'Assistant',
        expiresAt: new Date(Date.now() + 3_600_000),
        scopes: [
          ...organization.map((permission) => ({ permission, organizationId })),
          ...environment.map((permission) => ({
            permission,
            organizationId,
            projectId,
            environmentId,
          })),
        ],
      },
      fixture.password,
      {},
    );
    const authorization = `Bearer ${token.expose()}`;
    return {
      id: metadata.id,
      get: (path: string) => fixture.http().get(path).set('Authorization', authorization),
      post: (path: string, body: object, client?: string) => {
        const asked = fixture.http().post(path).set('Authorization', authorization);
        return (client === undefined ? asked : asked.set('Shipkeep-Client', client)).send(body);
      },
    };
  };
  const config = (name: string) => ({
    version: 1,
    name,
    build: { type: 'image', image: `ghcr.io/example/app@sha256:${'a'.repeat(64)}` },
    run: { port: 8080 },
  });

  it('finds the environment it reaches from its own scopes, and lists nothing else', async () => {
    const token = await issue(['environment.read', 'deploy.run']);
    const itself = await token.get('/api/v1/auth/api-token').expect(200);
    const { scopes } = itself.body as {
      scopes: { organizationId: string; projectId: string; environmentId: string }[];
    };
    const at = scopes[0];
    const environment = `/api/v1/organizations/${at.organizationId}/projects/${at.projectId}/environments/${at.environmentId}`;
    expect(environment).toBe(fixture.environment);
    await token.get(environment).expect(200);

    // The lists that show more than its environment stay closed, whatever it asks.
    await token.get('/api/v1/organizations').expect(401);
    await token.get(`${fixture.root}/projects`).expect(401);
    await token.get(`${fixture.project}/environments`).expect(401);
    await token.get(`${fixture.root}/nodes`).expect(403);
    await token
      .post(`${fixture.root}/repository-proposals`, { installationId: 21, repositoryId: 501 })
      .expect(403);
  });

  it('lists the servers with the permission to manage them, and only lists them', async () => {
    const token = await issue([], ['node.manage']);
    const answer = await token.get(`${fixture.root}/nodes`).expect(200);
    expect((answer.body as { items: unknown }).items).toBeInstanceOf(Array);
    await token.get(`/api/v1/organizations/${fixture.foreignId}/nodes`).expect(403);
    await token.post(`${fixture.root}/join-tokens`, { password: 'x' }).expect(401);
  });

  it('records the program that a token says it is used by', async () => {
    const token = await issue(['environment.read', 'deploy.run'], ['audit.read']);
    const applications = `${fixture.environment}/applications`;
    const created: Record<string, string> = {};
    for (const [name, client] of [
      ['through-mcp', 'mcp'],
      ['through-cli', 'cli'],
      ['through-nothing', undefined],
      ['through-other', '<script>alert(1)</script>'],
    ] as const) {
      const answer = await token.post(applications, { config: config(name) }, client).expect(201);
      created[name] = (answer.body as { id: string }).id;
    }
    const through = async (name: string) =>
      (
        await auditLog().findMany({
          where: { action: 'application.created', targetId: created[name] },
        })
      ).map((event) => [event.actorKind, event.actorId, event.through]);
    expect(await through('through-mcp')).toEqual([['api_token', token.id, 'mcp']]);
    expect(await through('through-cli')).toEqual([['api_token', token.id, 'cli']]);
    expect(await through('through-nothing')).toEqual([['api_token', token.id, null]]);
    expect(await through('through-other')).toEqual([['api_token', token.id, null]]);

    // Whoever reads the audit log sees it, on the page and in an export.
    const events = `${fixture.root}/audit-events`;
    const page = await token.get(`${events}?targetId=${created['through-mcp']}`).expect(200);
    expect((page.body as { items: unknown[] }).items).toMatchObject([{ through: 'mcp' }]);
    const text = await token.get(`${events}/export?targetId=${created['through-cli']}`).expect(200);
    expect(text.text).toContain('"through":"cli"');
  });

  it('says nothing of a browser session, whatever its request states', async () => {
    const answer = await fixture
      .post(`${fixture.environment}/applications`, 'owner', { config: config('by-a-person') })
      .set('Shipkeep-Client', 'mcp')
      .expect(201);
    const events = await auditLog().findMany({
      where: { action: 'application.created', targetId: (answer.body as { id: string }).id },
    });
    expect(events.map((event) => [event.actorKind, event.through])).toEqual([['user', null]]);
  });
});
