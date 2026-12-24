import { createHash, randomBytes } from 'node:crypto';

import { Secret } from '@shipkeep/domain';

import { auditLog } from '../../testing/audit-log';
import { agentCsr, enrollTestNode } from '../../testing/enroll-test-node';
import { tenantHttpFixture } from '../../testing/tenant-http';

import { EnrollNode } from './application/enroll-node';
import { ServerPairings } from './application/server-pairings';

interface Opened {
  id: string;
  reference: string;
  expiresAt: string;
  caFingerprint: string;
  gatewayAddress: string;
}
interface Shown {
  state: string;
  expiresAt: string;
  attemptsLeft: number;
  servers: {
    id: string;
    state: string;
    suggestedName: string | null;
    name: string | null;
    step: string | null;
    stopped: boolean;
    nodeId: string | null;
  }[];
}

const facts = {
  hostname: 'edge-pair.example.com',
  system: 'Ubuntu 24.04.4 LTS',
  architecture: 'x86_64',
  processors: 8,
  memoryBytes: 33_345_323_008,
  diskFreeBytes: 214_000_000_000,
  diskTotalBytes: 240_000_000_000,
};
const hashOf = (value: string) => createHash('sha256').update(value).digest('hex');

/** ADR 0043: a server presents itself, and an administrator accepts it. */
describe('adding a server over HTTP', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  const root = () => `${fixture.root}/server-pairings`;
  /** As the installer calls: no cookie, no Origin. */
  const server = (path: string, body: object) =>
    fixture.http().post(`/api/v1/server-pairings/${path}`).send(body);
  const open = async () => (await fixture.post(root(), 'admin', {}).expect(201)).body as Opened;
  const present = async (reference: string, more: object = {}) => {
    const secret = randomBytes(32).toString('base64url');
    const answer = await server('present', {
      reference,
      secretHash: hashOf(secret),
      facts: { ...facts, ...more },
    }).expect(200);
    const { code, ...pins } = answer.body as { code: string };
    return { secret, code, pins };
  };
  const read = async (id: string) =>
    (await fixture.get(`${root()}/${id}`, 'admin').expect(200)).body as Shown;
  const accept = (id: string, body: object, actor: 'owner' | 'admin' | 'member' = 'admin') =>
    fixture.post(`${root()}/${id}/accept`, actor, {
      publicAddress: null,
      password: fixture.password.expose(),
      ...body,
    });
  const answered = async (secret: string) =>
    (await server('answer', { secret }).expect(200)).body as unknown;
  const other = (code: string) => (code.startsWith('B') ? 'CCC-CCC' : 'BBB-BBB');

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
  });
  beforeEach(() => fixture.prisma.identityThrottle.deleteMany());
  afterAll(async () => {
    await fixture.close();
  });

  it('accepts the server whose terminal shows the code, once it was seen on the page', async () => {
    const opened = await open();
    expect(opened).toMatchObject({
      reference: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/) as string,
      caFingerprint: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) as string,
      gatewayAddress: expect.stringMatching(/^[^\s:]+:\d+$/) as string,
    });
    const { secret, code, pins } = await present(opened.reference);
    // What the installer compares with the pins of its command.
    const { caFingerprint, gatewayAddress } = opened;
    expect(pins).toEqual({ caFingerprint, gatewayAddress });
    expect(await answered(secret)).toEqual({ state: 'waiting', name: null });

    const page = await fixture.get(`${root()}/${opened.id}`, 'admin').expect(200);
    expect(page.body).toMatchObject({
      state: 'open',
      attemptsLeft: 5,
      servers: [{ state: 'waiting', facts, suggestedName: 'edge-pair', name: null }],
    });
    // The page never has what proves the terminal, nor anything a server authenticates with.
    for (const kept of [code, code.replace('-', ''), hashOf(secret), opened.reference])
      expect(JSON.stringify(page.body)).not.toContain(kept);

    const typed = code.toLowerCase().replace('-', ' ');
    const accepted = await accept(opened.id, {
      code: typed,
      name: 'web-1',
      publicAddress: '8.8.8.8',
    }).expect(200);
    const [shown] = (await read(opened.id)).servers;
    expect(accepted.body).toEqual({ outcome: 'found', serverId: shown.id, attemptsLeft: null });
    expect(shown).toMatchObject({ state: 'confirmed', name: 'web-1', publicAddress: '8.8.8.8' });
    expect(await answered(secret)).toEqual({ state: 'confirmed', name: 'web-1' });

    const events = await auditLog().findMany({
      where: { targetType: 'server_pairing', targetId: opened.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(events.map((event) => [event.action, event.actorId])).toEqual([
      ['fleet.server_pairing.opened', fixture.actors.admin.id],
      ['fleet.server_pairing.presented', null],
      ['fleet.server_pairing.confirmed', fixture.actors.admin.id],
    ]);
    expect(events[2]?.metadata).toMatchObject({ name: 'web-1', publicAddress: '8.8.8.8', facts });
    for (const kept of [code, secret, hashOf(secret), opened.reference])
      expect(JSON.stringify(events)).not.toContain(kept);

    // It is over for everyone else, and for a second acceptance.
    await fixture.prisma.identityThrottle.deleteMany();
    await server('present', {
      reference: opened.reference,
      secretHash: hashOf('another'),
      facts,
    }).expect(409);
    await accept(opened.id, { code, name: 'web-2' })
      .expect(409)
      .expect((response) => {
        expect(response.body).toMatchObject({ code: 'pairing_closed' });
      });
  });

  it('gives the same code to a server that asks again, and records it once', async () => {
    const opened = await open();
    const secretHash = hashOf('a lost answer');
    const ask = () => server('present', { reference: opened.reference, secretHash, facts });
    const [first, again] = [await ask().expect(200), await ask().expect(200)];
    expect(again.body).toEqual(first.body);
    expect((await read(opened.id)).servers).toHaveLength(1);
  });

  it('takes three servers, and refuses those the code does not designate', async () => {
    const opened = await open();
    const servers = [
      await present(opened.reference),
      await present(opened.reference, { hostname: 'srv-41' }),
      await present(opened.reference, { hostname: '10' }),
    ];
    expect(new Set(servers.map(({ code }) => code)).size).toBe(3);
    await server('present', { reference: opened.reference, secretHash: hashOf('fourth'), facts })
      .expect(409)
      .expect((response) => {
        expect(response.body).toMatchObject({ code: 'pairing_full' });
      });
    // A host name that makes no valid name suggests none.
    expect((await read(opened.id)).servers.map((one) => one.suggestedName)).toEqual([
      'edge-pair',
      'srv-41',
      null,
    ]);
    const designated = await fixture
      .post(`${root()}/${opened.id}/code`, 'admin', { code: servers[1]?.code })
      .expect(200);
    expect(designated.body).toMatchObject({
      outcome: 'found',
      serverId: (await read(opened.id)).servers[1]?.id,
    });
    await accept(opened.id, { code: servers[1]?.code, name: 'web-41' }).expect(200);
    expect(await Promise.all(servers.map(({ secret }) => answered(secret)))).toEqual([
      { state: 'refused', name: null },
      { state: 'confirmed', name: 'web-41' },
      { state: 'refused', name: null },
    ]);
  });

  it('ends after five wrong codes, whatever the request carries', async () => {
    const opened = await open();
    const { secret, code } = await present(opened.reference);
    // Not a code: a slip costs nothing.
    await fixture.post(`${root()}/${opened.id}/code`, 'admin', { code: 'KTR' }).expect(400);
    for (const left of [4, 3, 2, 1, 0]) {
      // A key that replays an answer does not take the attempt back.
      const wrong = await fixture
        .post(`${root()}/${opened.id}/${left > 1 ? 'code' : 'accept'}`, 'admin', {
          code: other(code),
          ...(left > 1
            ? {}
            : { name: 'web-5', publicAddress: null, password: 'not even the right password' }),
        })
        .set('Idempotency-Key', `wrong-code-${opened.id}-${String(left)}`)
        .expect(200);
      expect(wrong.body).toEqual({ outcome: 'wrong', serverId: null, attemptsLeft: left });
      await fixture.prisma.identityThrottle.deleteMany();
    }
    expect(await read(opened.id)).toMatchObject({ state: 'ended', attemptsLeft: 0 });
    await accept(opened.id, { code, name: 'web-5' }).expect(409);
    expect(await answered(secret)).toEqual({ state: 'refused', name: null });
  });

  it('asks for the password, a free name and a public address before it accepts', async () => {
    await enrollTestNode(fixture, { name: 'web-taken', facts: {} });
    const opened = await open();
    const { code } = await present(opened.reference);
    for (const [body, status] of [
      [{ code, name: 'web-6', password: 'incorrect fixture password' }, 401],
      [{ code, name: 'web-taken' }, 409],
      [{ code, name: 'Web 6' }, 400],
      [{ code, name: 'web-6', publicAddress: '10.0.0.5' }, 400],
      [{ code, name: 'web-6', publicAddress: '8.8.8.8; reboot' }, 400],
      [{ code, name: 'web-6', surprise: true }, 400],
    ] as const) {
      await accept(opened.id, body).expect(status);
      await fixture.prisma.identityThrottle.deleteMany();
    }
    // Two pairings cannot promise the same name.
    const second = await open();
    const later = await present(second.reference);
    await accept(opened.id, { code, name: 'web-6' }).expect(200);
    await fixture.prisma.identityThrottle.deleteMany();
    await accept(second.id, { code: later.code, name: 'web-6' }).expect(409);
  });

  it('gives a name to one of two servers accepted at the same time by two people', async () => {
    const [one, two] = [await open(), await open()];
    const [first, second] = [await present(one.reference), await present(two.reference)];
    const answers = await Promise.all([
      accept(one.id, { code: first.code, name: 'web-twice' }, 'admin'),
      accept(two.id, { code: second.code, name: 'web-twice' }, 'owner'),
    ]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
  });

  it('gives its hour from the acceptance, and none to a pairing that ended meanwhile', async () => {
    const pairings = fixture.app.get(ServerPairings);
    const { id: userId, securityVersion } = await fixture.prisma.user.findUniqueOrThrow({
      where: { id: fixture.actors.admin.id },
    });
    const context = { userId, securityVersion, ip: '127.0.0.1', userAgent: 'test' };
    // The password takes this long to check, from where the clock is read first.
    const acceptedAfter = async (minutes: number, name: string) => {
      const opened = await open();
      const { code } = await present(opened.reference);
      const start = Date.now();
      let reads = 0;
      const clock = () => new Date(start + (reads++ < 2 ? 0 : minutes * 60_000));
      await fixture.prisma.identityThrottle.deleteMany();
      const result = await pairings.accept(
        context,
        fixture.organizationId,
        opened.id,
        { code, name, publicAddress: null },
        fixture.password,
        {},
        clock,
      );
      return { start, result, shown: await read(opened.id) };
    };
    const { start, shown } = await acceptedAfter(20, 'web-20');
    expect(new Date(shown.expiresAt).getTime()).toBe(start + 80 * 60_000);
    await expect(acceptedAfter(61, 'web-61')).rejects.toMatchObject({ code: 'pairing_closed' });
  });

  it('refuses a server, one accepted by mistake included', async () => {
    const opened = await open();
    const { secret, code } = await present(opened.reference);
    await accept(opened.id, { code, name: 'web-7' }).expect(200);
    for (let i = 0; i < 2; i++)
      await fixture.post(`${root()}/${opened.id}/refuse`, 'admin', {}).expect(204);
    expect(await answered(secret)).toEqual({ state: 'refused', name: null });
    expect(
      await auditLog().count({
        where: { targetId: opened.id, action: 'fleet.server_pairing.ended' },
      }),
    ).toBe(1);
  });

  it('follows the installation, and joins with the name and the address accepted', async () => {
    const opened = await open();
    const { secret, code } = await present(opened.reference);
    const progress = (step: string, more: object = {}) =>
      server('progress', { secret, step, ...more });
    const where = async () => {
      const [shown] = (await read(opened.id)).servers;
      return { step: shown.step, stopped: shown.stopped, nodeId: shown.nodeId };
    };
    // Nothing is given to a server that nobody accepted.
    await progress('docker').expect(409);
    await server('join-token', { secret }).expect(409);
    await accept(opened.id, { code, name: 'web-10', publicAddress: '8.8.4.4' }).expect(200);
    expect(await where()).toEqual({ step: null, stopped: false, nodeId: null });
    for (const body of [{}, { step: 'reboot' }, { step: 'docker', stopped: 'yes' }])
      await server('progress', { secret, ...body }).expect(400);

    await progress('docker').expect(204);
    await progress('docker', { stopped: true }).expect(204);
    expect(await where()).toEqual({ step: 'docker', stopped: true, nodeId: null });
    // Run again, it goes on; the same news twice is recorded once.
    for (const step of ['docker', 'docker', 'caddy', 'builds', 'agent'])
      await progress(step).expect(204);
    expect(await where()).toEqual({ step: 'agent', stopped: false, nodeId: null });

    const exchange = async () =>
      ((await server('join-token', { secret }).expect(200)).body as { token: string }).token;
    const enroll = async (token: string) =>
      fixture.app.get(EnrollNode).execute({
        joinToken: new Secret(token),
        csrPem: await agentCsr(),
        // What the agent says of itself changes nothing to what was accepted.
        facts: { hostname: 'ubuntu-noble-latest' },
        name: 'another-name',
        agentVersion: '0.1.0',
      });
    const lost = await exchange();
    const token = await exchange();
    expect(token).not.toBe(lost);
    await expect(enroll(lost)).rejects.toMatchObject({ code: 'join_token_rejected' });
    const { nodeId } = await enroll(token);

    expect(await where()).toEqual({ step: 'agent', stopped: false, nodeId });
    const node = await fixture.get(`${fixture.root}/nodes/${nodeId}`, 'admin').expect(200);
    expect(node.body).toMatchObject({ name: 'web-10', publicAddresses: ['8.8.4.4'] });
    expect(await answered(secret)).toEqual({ state: 'joined', name: 'web-10' });
    // It joined: nothing more is given, and it is removed from its own page.
    await server('join-token', { secret }).expect(409);
    await progress('docker').expect(409);
    await fixture
      .post(`${root()}/${opened.id}/refuse`, 'admin', {})
      .expect(409)
      .expect((response) => {
        expect(response.body).toMatchObject({ code: 'pairing_joined' });
      });

    const events = await auditLog().findMany({ orderBy: { createdAt: 'asc' } });
    expect(
      events
        .filter(({ action }) => action === 'fleet.server_pairing.progressed')
        .map(({ metadata }) => metadata),
    ).toMatchObject([
      { step: 'docker', stopped: false },
      { step: 'docker', stopped: true },
      { step: 'docker', stopped: false },
      { step: 'caddy' },
      { step: 'builds' },
      { step: 'agent' },
    ]);
    expect(events.find((event) => event.targetId === nodeId)?.metadata).toMatchObject({
      name: 'web-10',
      pairingId: opened.id,
      publicAddress: '8.8.4.4',
    });
    for (const kept of [secret, token, lost]) expect(JSON.stringify(events)).not.toContain(kept);
  });

  it('gives a server refused after its acceptance no way in', async () => {
    const opened = await open();
    const { secret, code } = await present(opened.reference);
    await accept(opened.id, { code, name: 'web-11' }).expect(200);
    const { token } = (await server('join-token', { secret }).expect(200)).body as {
      token: string;
    };
    await fixture.post(`${root()}/${opened.id}/refuse`, 'admin', {}).expect(204);
    await expect(
      fixture.app.get(EnrollNode).execute({
        joinToken: new Secret(token),
        csrPem: await agentCsr(),
        facts: { hostname: 'web-11' },
        agentVersion: '0.1.0',
      }),
    ).rejects.toMatchObject({ code: 'join_token_rejected' });
    await server('join-token', { secret }).expect(409);
  });

  it('is over after an hour, and deleted when the next one opens', async () => {
    const opened = await open();
    const { secret, code } = await present(opened.reference);
    await fixture.database.runTenant(fixture.organizationId, () =>
      fixture.database.client.serverPairing.update({
        where: { id: opened.id },
        data: { createdAt: new Date(0), expiresAt: new Date(1) },
      }),
    );
    expect((await read(opened.id)).state).toBe('expired');
    expect(await answered(secret)).toEqual({ state: 'expired', name: null });
    await accept(opened.id, { code, name: 'web-8' }).expect(409);
    await open();
    await fixture.get(`${root()}/${opened.id}`, 'admin').expect(404);
    await server('answer', { secret }).expect(409);
  });

  it('answers nobody else', async () => {
    const opened = await open();
    const { code } = await present(opened.reference);
    for (const actor of ['member', 'projectAdmin', 'outsider'] as const) {
      await fixture.post(root(), actor, {}).expect(404);
      await fixture.get(`${root()}/${opened.id}`, actor).expect(404);
      await fixture.post(`${root()}/${opened.id}/code`, actor, { code }).expect(404);
      await fixture.post(`${root()}/${opened.id}/refuse`, actor, {}).expect(404);
    }
    await accept(opened.id, { code, name: 'web-9' }, 'member').expect(404);
    // The owner of another organization does not find it there.
    const foreign = `/api/v1/organizations/${fixture.foreignId}/server-pairings/${opened.id}`;
    await fixture.get(foreign, 'owner').expect(404);
    await fixture.post(`${foreign}/code`, 'owner', { code }).expect(404);
    await fixture.post(`${foreign}/refuse`, 'owner', {}).expect(404);
  });

  it('refuses what a server should not send, without saying why a reference fails', async () => {
    const opened = await open();
    const secretHash = hashOf('malicious');
    const valid = { reference: opened.reference, secretHash, facts };
    for (const body of [
      { ...valid, facts: { ...facts, hostname: 'web-1\u001b[2J' } },
      { ...valid, facts: { ...facts, hostname: "'; DROP TABLE nodes; --" } },
      { ...valid, facts: { ...facts, system: '<script>alert(1)</script>' } },
      { ...valid, facts: { ...facts, processors: '8' } },
      { ...valid, facts: { ...facts, extra: 'x' } },
      { ...valid, facts: [facts] },
      { ...valid, secretHash: secretHash.toUpperCase() },
      { ...valid, reference: `${opened.reference}\n` },
      { ...valid, organizationId: fixture.organizationId },
      { reference: opened.reference, secretHash },
    ])
      await server('present', body).expect(400);
    await server('present', { ...valid, note: 'a'.repeat(5000) }).expect(413);
    await server('present', { ...valid, reference: 'A'.repeat(22) })
      .expect(409)
      .expect((response) => {
        expect(response.body).toMatchObject({ code: 'pairing_unavailable' });
      });
    for (const secret of ['A'.repeat(43), opened.reference.padEnd(43, 'A')])
      await server('answer', { secret }).expect(409);
    expect((await read(opened.id)).servers).toEqual([]);
  });
});
