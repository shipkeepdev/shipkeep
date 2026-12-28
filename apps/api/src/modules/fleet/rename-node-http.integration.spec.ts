import { SYSTEM_ACTOR } from '@shipkeep/domain';

import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { auditLog } from '../../testing/audit-log';
import { enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';

import { OrderedServers } from './application/ordered-servers';
import { NODE_STORE, type NodeStore } from './application/ports';

/** A server gets another name: only the control plane knows it, and nothing on the server changes. */
describe('renaming a server over HTTP', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  const enroll = (name: string) => enrollTestNode(fixture, { name, facts: { hostname: name } });
  const rename = (
    nodeId: string,
    name: unknown,
    actor: 'admin' | 'owner' | 'member' | 'projectAdmin' = 'admin',
  ) => fixture.post(`${fixture.root}/nodes/${nodeId}/name`, actor, { name });
  const nameOf = async (nodeId: string) =>
    (
      (await fixture.get(`${fixture.root}/nodes/${nodeId}`, 'admin').expect(200)).body as {
        name: string;
      }
    ).name;
  const audited = (targetId: string) =>
    auditLog().findMany({
      where: { action: 'fleet.node.renamed', targetId },
      orderBy: { createdAt: 'asc' },
    });

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
  });
  beforeEach(() => fixture.prisma.identityThrottle.deleteMany());
  afterAll(async () => {
    await fixture.close();
  });

  it('gives a server another name, once per change, and frees the one it had', async () => {
    const nodeId = await enroll('a835008650');
    const before = await fixture.get(`${fixture.root}/nodes/${nodeId}`, 'admin').expect(200);
    const renamed = await rename(nodeId, 'prod-1').expect(200);
    expect(renamed.body).toMatchObject({ id: nodeId, name: 'prod-1' });
    const after = await fixture.get(`${fixture.root}/nodes/${nodeId}`, 'admin').expect(200);
    expect(after.body).toEqual({ ...(before.body as object), name: 'prod-1' });
    // The same name again changes nothing and records nothing more.
    await rename(nodeId, 'prod-1', 'owner').expect(200);
    expect((await audited(nodeId)).map((event) => [event.actorId, event.metadata])).toEqual([
      [fixture.actors.admin.id, { name: 'prod-1', previous: 'a835008650' }],
    ]);
    // Another machine takes the old one, and a removal asks for the new one.
    await enroll('a835008650');
    const confirm = (name: string) =>
      fixture.post(`${fixture.root}/confirmations`, 'admin', {
        action: 'node.remove',
        target: nodeId,
        name,
      });
    await confirm('a835008650').expect(400);
    const { token } = (await confirm('prod-1').expect(201)).body as { token: string };
    await fixture
      .post(`${fixture.root}/nodes/${nodeId}/remove`, 'admin', { confirmation: token })
      .expect(204);
    await rename(nodeId, 'prod-2').expect(404);
    expect(await nameOf(nodeId)).toBe('prod-1');
  });

  it('refuses a name another server has, or one that is on its way', async () => {
    const nodeId = await enroll('web-first');
    await enroll('web-second');
    const taken = async (name: string) => {
      await rename(nodeId, name)
        .expect(409)
        .expect((response) => {
          expect(response.body).toMatchObject({ code: 'node_name_taken' });
        });
    };
    await taken('web-second');
    const ordered = fixture.app.get(OrderedServers);
    const { pairingId } = await ordered.open(
      fixture.organizationId,
      'web-ordered',
      (reference) => reference,
      SYSTEM_ACTOR,
    );
    await taken('web-ordered');
    expect(await nameOf(nodeId)).toBe('web-first');
    expect(await audited(nodeId)).toEqual([]);
    await ordered.notCreated(fixture.organizationId, pairingId);
    await rename(nodeId, 'web-ordered').expect(200);
  });

  it('gives one name to one of two servers that ask at once', async () => {
    const [one, two] = [await enroll('race-one'), await enroll('race-two')];
    const answers = await Promise.all([rename(one, 'race-won'), rename(two, 'race-won')]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect([await nameOf(one), await nameOf(two)]).toContain('race-won');
    expect([...(await audited(one)), ...(await audited(two))]).toHaveLength(1);
  });

  it('changes nothing when the name is no longer the one that was read', async () => {
    const nodeId = await enroll('swap-now');
    const stale = await fixture.app
      .get(PrismaUnitOfWork)
      .runTenant(fixture.organizationId, () =>
        fixture.app
          .get<NodeStore>(NODE_STORE)
          .rename(fixture.organizationId, nodeId, 'swap-before', 'swap-after'),
      );
    expect(stale).toBeUndefined();
    expect(await nameOf(nodeId)).toBe('swap-now');
  });

  it('refuses what is not a name', async () => {
    const nodeId = await enroll('strict');
    for (const name of [
      '',
      'ab',
      'Prod-1',
      '1prod',
      '-prod',
      'prod-',
      'prod_1',
      'prod 1',
      'prod.1',
      'prod\n1',
      'prod\u0000',
      '../../etc/passwd',
      'prod;reboot',
      '$(reboot)',
      '<b>prod</b>',
      "x' OR '1'='1",
      'pröd',
      'x'.repeat(41),
      'x'.repeat(10_000),
      null,
      7,
      ['prod-1'],
      { name: 'prod-1' },
      undefined,
    ]) {
      await fixture.prisma.identityThrottle.deleteMany();
      await rename(nodeId, name).expect(400);
    }
    expect(await nameOf(nodeId)).toBe('strict');
    expect(await audited(nodeId)).toEqual([]);
  });

  it('is for the administrators of the organization of the server', async () => {
    const nodeId = await enroll('guarded');
    await rename(nodeId, 'mine', 'member').expect(404);
    await rename(nodeId, 'mine', 'projectAdmin').expect(404);
    await fixture
      .post(`/api/v1/organizations/${fixture.foreignId}/nodes/${nodeId}/name`, 'owner', {
        name: 'mine',
      })
      .expect(404);
    expect(await nameOf(nodeId)).toBe('guarded');
  });
});
