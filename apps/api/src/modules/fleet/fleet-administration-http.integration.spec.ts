import * as x509 from '@peculiar/x509';
import { Client } from 'pg';
import { Secret } from '@shipkeep/domain';

import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { auditLog } from '../../testing/audit-log';
import { tenantHttpFixture } from '../../testing/tenant-http';

import { AuthenticateNode } from './application/authenticate-node';
import { EnrollNode } from './application/enroll-node';
import { NodeLiveness } from './application/node-liveness';
import {
  FLEET_TRANSACTION,
  type FleetTransaction,
  NODE_READOPTION_STORE,
  NODE_STORE,
  type NodeReadoptionStore,
  type NodeStore,
} from './application/ports';
import { NodeReadoptions } from './application/readopt-node';
import { NodeAuthenticationError } from './domain/node-identity';
import {
  generateEd25519KeyPair,
  importPrivateKey,
  importPublicKey,
  SIGNING_ALGORITHM,
} from './infrastructure/ca/x509';
import { X509CertificateAuthority } from './infrastructure/ca/x509-certificate-authority';

async function agentCsr(): Promise<string> {
  const pair = await generateEd25519KeyPair();
  const csr = await x509.Pkcs10CertificateRequestGenerator.create({
    name: 'CN=agent',
    keys: {
      publicKey: await importPublicKey(pair.publicKeyPem),
      privateKey: await importPrivateKey(pair.privateKeyPem),
    },
    signingAlgorithm: SIGNING_ALGORITHM,
  });
  return csr.toString('pem');
}

/** PLAN M2.7a: join token issuance and node listing over HTTP. */
describe('fleet administration over HTTP', () => {
  let fixture: Awaited<ReturnType<typeof tenantHttpFixture>>;
  const resetLimits = () => fixture.prisma.identityThrottle.deleteMany();

  beforeAll(async () => {
    fixture = await tenantHttpFixture();
  });
  afterAll(async () => {
    await fixture.close();
  });

  it('issues a single-use join token to organization administrators after a fresh proof', async () => {
    const proof = { password: fixture.password.expose() };
    const issued = await fixture.post(`${fixture.root}/join-tokens`, 'admin', proof).expect(201);
    const body = issued.body as { id: string; token: string; caFingerprint: string };
    expect(body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.caFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(Object.keys(issued.body as object).sort()).toEqual([
      'caFingerprint',
      'expiresAt',
      'gatewayAddress',
      'id',
      'token',
    ]);
    expect((issued.body as { gatewayAddress: string }).gatewayAddress).toMatch(/^[^\s:]+:\d+$/);
    const events = await auditLog().findMany({
      where: { action: 'fleet.join_token.issued', targetId: body.id },
    });
    expect(events.map((event) => [event.actorId, event.organizationId])).toEqual([
      [fixture.actors.admin.id, fixture.organizationId],
    ]);
    expect(JSON.stringify(events)).not.toContain(body.token);

    await resetLimits();
    await fixture
      .post(`${fixture.root}/join-tokens`, 'admin', { password: 'incorrect fixture password' })
      .expect(401);
    for (const actor of ['member', 'projectAdmin', 'outsider'] as const) {
      await resetLimits();
      await fixture.post(`${fixture.root}/join-tokens`, actor, proof).expect(404);
    }
    await resetLimits();
    await fixture.post(`${fixture.root}/join-tokens`, 'admin', {}).expect(400);
  });

  it('lists only the organization nodes, to its administrators', async () => {
    await resetLimits();
    const issued = await fixture
      .post(`${fixture.root}/join-tokens`, 'owner', { password: fixture.password.expose() })
      .expect(201);
    const enrolled = await fixture.app.get(EnrollNode).execute({
      joinToken: new Secret((issued.body as { token: string }).token),
      csrPem: await agentCsr(),
      facts: { hostname: 'edge-http.example.com' },
      agentVersion: '0.1.0',
    });
    const page = await fixture.get(`${fixture.root}/nodes`, 'admin').expect(200);
    expect((page.body as { items: { id: string; name: string }[] }).items).toEqual([
      expect.objectContaining({ id: enrolled.nodeId, name: 'edge-http', status: 'enrolling' }),
    ]);
    expect(JSON.stringify(page.body)).not.toMatch(/certificate|token_hash|tokenHash/);
    for (const actor of ['member', 'projectAdmin', 'outsider'] as const)
      await fixture.get(`${fixture.root}/nodes`, actor).expect(404);
    // The fixture owner also owns the foreign organization, which has no node.
    const foreign = await fixture
      .get(`/api/v1/organizations/${fixture.foreignId}/nodes`, 'owner')
      .expect(200);
    expect(foreign.body).toEqual({ items: [], nextCursor: null });

    // A connected agent's heartbeat makes the node ready, audited once (M3.4c1).
    const identity = {
      organizationId: fixture.organizationId,
      nodeId: enrolled.nodeId,
      serial: '',
    };
    await fixture.app.get(NodeLiveness).heartbeat(identity);
    await fixture.app.get(NodeLiveness).heartbeat(identity);
    const ready = await fixture.get(`${fixture.root}/nodes`, 'admin').expect(200);
    expect((ready.body as { items: { status: string }[] }).items[0]?.status).toBe('ready');
    const events = await auditLog().findMany({
      where: { action: 'fleet.node.ready', targetId: enrolled.nodeId },
    });
    expect(events.map((event) => event.metadata)).toEqual([{ from: 'enrolling' }]);

    // A hello records the agent's version when it changed, audited once (ADR 0028).
    await fixture.app.get(NodeLiveness).hello(identity, '0.1.0');
    await fixture.app.get(NodeLiveness).hello(identity, '0.2.0-alpha.1');
    await fixture.app.get(NodeLiveness).hello(identity, '0.2.0-alpha.1');
    const upgraded = await fixture.get(`${fixture.root}/nodes`, 'admin').expect(200);
    expect((upgraded.body as { items: { facts: object }[] }).items[0]?.facts).toEqual({
      hostname: 'edge-http.example.com',
      agent_version: '0.2.0-alpha.1',
    });
    const versions = await auditLog().findMany({
      where: { action: 'fleet.node.agent_version_changed', targetId: enrolled.nodeId },
    });
    expect(versions.map((event) => event.metadata)).toEqual([
      { from: '0.1.0', to: '0.2.0-alpha.1' },
    ]);
  });

  it('removes a node only with a confirmation for that node, revoking its certificates', async () => {
    const enroll = async (hostname: string, role?: string) => {
      await resetLimits();
      const issued = await fixture
        .post(`${fixture.root}/join-tokens`, 'owner', { password: fixture.password.expose() })
        .expect(201);
      return fixture.app.get(EnrollNode).execute({
        joinToken: new Secret((issued.body as { token: string }).token),
        csrPem: await agentCsr(),
        facts: { hostname, ...(role ? { role } : {}) },
        agentVersion: '0.1.0',
      });
    };
    const target = await enroll('edge-remove.example.com');
    const sibling = await enroll('edge-keep.example.com');
    const confirm = async (nodeId: string, name: string) =>
      (
        (
          await fixture
            .post(`${fixture.root}/confirmations`, 'admin', {
              action: 'node.remove',
              target: nodeId,
              name,
            })
            .expect(201)
        ).body as { token: string }
      ).token;
    const remove = (nodeId: string, body: object, actor: 'admin' | 'member' = 'admin') =>
      fixture.post(`${fixture.root}/nodes/${nodeId}/remove`, actor, body);

    await remove(target.nodeId, {}).expect(400);
    const forSibling = await confirm(sibling.nodeId, 'edge-keep');
    await remove(target.nodeId, { confirmation: forSibling })
      .expect(400)
      .expect((response) => {
        expect(response.body).toMatchObject({ code: 'confirmation_rejected' });
      });
    const token = await confirm(target.nodeId, 'edge-remove');
    await remove(target.nodeId, { confirmation: token }, 'member').expect(404);
    await remove(target.nodeId, { confirmation: token }).expect(204);
    await remove(target.nodeId, { confirmation: token }).expect(404);
    // Out of the list, and still found by its id: past deployments name it.
    const left = await fixture.get(`${fixture.root}/nodes`, 'admin').expect(200);
    const ids = (left.body as { items: { id: string }[] }).items.map(({ id }) => id);
    expect(ids).toContain(sibling.nodeId);
    expect(ids).not.toContain(target.nodeId);
    const gone = await fixture.get(`${fixture.root}/nodes/${target.nodeId}`, 'admin').expect(200);
    expect(gone.body).toMatchObject({ name: 'edge-remove', status: 'removed' });
    // Installed again, it gets its name back, as often as it leaves; two never have it at once.
    const again = await enroll('edge-remove.example.com');
    await expect(enroll('edge-remove.example.com')).rejects.toMatchObject({
      code: 'node_name_taken',
    });
    await remove(again.nodeId, {
      confirmation: await confirm(again.nodeId, 'edge-remove'),
    }).expect(204);
    const third = await enroll('edge-remove.example.com');
    const named = await fixture.get(`${fixture.root}/nodes`, 'admin').expect(200);
    expect(
      (named.body as { items: { id: string; name: string }[] }).items
        .filter(({ name }) => name === 'edge-remove')
        .map(({ id }) => id),
    ).toEqual([third.nodeId]);
    // The machine of the control plane stays while its agent is connected: it upgrades the control
    // plane, and nothing else would. Silent past its lease, as a machine lost and restored elsewhere,
    // it goes.
    const heard = new Client({ connectionString: fixture.databaseUrl });
    await heard.connect();
    try {
      for (const role of ['control-plane-only', 'control-plane']) {
        const panel = await enroll(`panel-${role}.example.com`, role);
        await heard.query(
          "UPDATE nodes SET status = 'ready', last_heartbeat_at = now() WHERE id = $1",
          [panel.nodeId],
        );
        await remove(panel.nodeId, { confirmation: await confirm(panel.nodeId, `panel-${role}`) })
          .expect(409)
          .expect((response) => {
            expect(response.body).toMatchObject({ code: 'node_runs_control_plane' });
          });
        await heard.query(
          "UPDATE nodes SET last_heartbeat_at = now() - interval '2 minutes' WHERE id = $1",
          [panel.nodeId],
        );
        await remove(panel.nodeId, {
          confirmation: await confirm(panel.nodeId, `panel-${role}`),
        }).expect(204);
      }
    } finally {
      await heard.end();
    }

    const admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    try {
      const nodes = await admin.query<{ id: string; status: string }>(
        'SELECT id,status FROM nodes WHERE id = ANY($1)',
        [[target.nodeId, sibling.nodeId]],
      );
      expect(nodes.rows.find((row) => row.id === target.nodeId)?.status).toBe('removed');
      expect(nodes.rows.find((row) => row.id === sibling.nodeId)?.status).not.toBe('removed');
      const live = await admin.query(
        'SELECT id FROM node_certificates WHERE node_id=$1 AND revoked_at IS NULL',
        [target.nodeId],
      );
      expect(live.rowCount).toBe(0);
    } finally {
      await admin.end();
    }
    const events = await auditLog().findMany({
      where: { action: 'fleet.node.removed', targetId: target.nodeId },
    });
    expect(events.map((event) => event.actorId)).toEqual([fixture.actors.admin.id]);
  });

  it('sets the declared public addresses of a node, to administrators only, audited', async () => {
    await resetLimits();
    const issued = await fixture
      .post(`${fixture.root}/join-tokens`, 'owner', { password: fixture.password.expose() })
      .expect(201);
    const enrolled = await fixture.app.get(EnrollNode).execute({
      joinToken: new Secret((issued.body as { token: string }).token),
      csrPem: await agentCsr(),
      facts: { hostname: 'edge-public.example.com' },
      agentVersion: '0.1.0',
    });
    const path = `${fixture.root}/nodes/${enrolled.nodeId}/public-addresses`;
    const set = (publicAddresses: unknown, actor: 'admin' | 'owner' | 'member' = 'admin') =>
      fixture.post(path, actor, { publicAddresses });
    const audited = () =>
      auditLog().findMany({
        where: { action: 'fleet.node.public_addresses_changed', targetId: enrolled.nodeId },
        orderBy: { createdAt: 'asc' },
      });

    const saved = await set(['8.8.8.8', '2606:4700:4700:0:0:0:0:1111', '8.8.8.8']).expect(200);
    expect(saved.body).toMatchObject({
      id: enrolled.nodeId,
      publicAddresses: ['8.8.8.8', '2606:4700:4700::1111'],
    });
    const listed = await fixture.get(`${fixture.root}/nodes`, 'admin').expect(200);
    expect(
      (listed.body as { items: { id: string; publicAddresses: string[] }[] }).items.find(
        (node) => node.id === enrolled.nodeId,
      )?.publicAddresses,
    ).toEqual(['8.8.8.8', '2606:4700:4700::1111']);
    // The same list, in another notation, changes nothing and records nothing more.
    await set(['8.8.8.8', '2606:4700:4700::1111']).expect(200);
    expect((await audited()).map((event) => [event.actorId, event.metadata])).toEqual([
      [
        fixture.actors.admin.id,
        {
          name: 'edge-public',
          addresses: ['8.8.8.8', '2606:4700:4700::1111'],
          previous: [],
        },
      ],
    ]);

    for (const [value, code] of [
      [['edge-public.example.com'], 'node_public_address_invalid'],
      [['10.0.0.5'], 'node_public_address_not_public'],
      [['169.254.169.254'], 'node_public_address_not_public'],
      [['::ffff:8.8.8.8'], 'node_public_address_ipv4_embedded'],
      [[' 8.8.8.8'], 'node_public_address_invalid'],
      [['fe80::1%eth0'], 'node_public_address_invalid'],
      // Length is the domain's check too, so an oversized value keeps its position.
      [['x'.repeat(46)], 'node_public_address_invalid'],
    ] as const) {
      await resetLimits();
      await set(value)
        .expect(400)
        .expect((response) => {
          expect(response.body).toMatchObject({ code, details: { index: 0 } });
        });
    }
    for (const value of [
      Array.from({ length: 9 }, (_, i) => `8.8.8.${String(i + 1)}`),
      [8],
      '8.8.8.8',
      null,
    ]) {
      await resetLimits();
      await set(value).expect(400);
    }
    await resetLimits();
    await set(['1.1.1.1'], 'member').expect(404);
    await fixture
      .post(`${fixture.root}/nodes/${enrolled.nodeId}/public-addresses`, 'projectAdmin', {
        publicAddresses: ['1.1.1.1'],
      })
      .expect(404);
    // A node of another organization is not found from this one, even by its owner.
    await fixture
      .post(
        `/api/v1/organizations/${fixture.foreignId}/nodes/${enrolled.nodeId}/public-addresses`,
        'owner',
        { publicAddresses: ['1.1.1.1'] },
      )
      .expect(404);

    // The write is a compare-and-swap on the list the command read: a stale one changes nothing.
    const stale = await fixture.app
      .get(PrismaUnitOfWork)
      .runTenant(fixture.organizationId, () =>
        fixture.app
          .get<NodeStore>(NODE_STORE)
          .setPublicAddresses(fixture.organizationId, enrolled.nodeId, [], ['1.1.1.1']),
      );
    expect(stale).toBeUndefined();

    const cleared = await set([], 'owner').expect(200);
    expect((cleared.body as { publicAddresses: string[] }).publicAddresses).toEqual([]);
    expect((await audited()).map((event) => event.actorId)).toEqual([
      fixture.actors.admin.id,
      fixture.actors.owner.id,
    ]);

    const admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    try {
      // The database bounds the list for any other writer.
      await expect(
        admin.query('UPDATE nodes SET public_addresses=$1 WHERE id=$2', [
          Array.from({ length: 9 }, () => '8.8.8.8'),
          enrolled.nodeId,
        ]),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        admin.query('UPDATE nodes SET public_addresses=ARRAY[NULL]::varchar[] WHERE id=$1', [
          enrolled.nodeId,
        ]),
      ).rejects.toMatchObject({ code: '23514' });
    } finally {
      await admin.end();
    }
  });

  // #487: a restore from a backup older than the node's last renewal rolled its registered
  // certificate back; the agent holds the renewed one, which the restored registry never saw.
  it('re-adopts a server whose renewed certificate a restore rolled back, after a fresh proof', async () => {
    await resetLimits();
    const issued = await fixture
      .post(`${fixture.root}/join-tokens`, 'owner', { password: fixture.password.expose() })
      .expect(201);
    const enrolled = await fixture.app.get(EnrollNode).execute({
      joinToken: new Secret((issued.body as { token: string }).token),
      csrPem: await agentCsr(),
      facts: { hostname: 'edge-readopt.example.com' },
      agentVersion: '0.1.0',
    });
    const admin = new Client({ connectionString: fixture.databaseUrl });
    await admin.connect();
    const registered = await admin
      .query<{ serial: string }>('SELECT serial FROM node_certificates WHERE node_id = $1', [
        enrolled.nodeId,
      ])
      .then((result) => result.rows)
      .finally(() => admin.end());
    expect(registered).toHaveLength(1);
    const lost = await fixture.app
      .get(X509CertificateAuthority)
      .issueNodeCertificate(await agentCsr(), {
        organizationId: fixture.organizationId,
        nodeId: enrolled.nodeId,
      });
    const presented = {
      organizationId: fixture.organizationId,
      nodeId: enrolled.nodeId,
      serial: lost.serial,
    };
    const authenticate = fixture.app.get(AuthenticateNode);
    await expect(authenticate.execute(presented)).rejects.toBeInstanceOf(NodeAuthenticationError);
    // What the gateway does with a certificate TLS verified and the registry refused.
    await fixture.app
      .get(NodeReadoptions)
      .notice(presented, { notBefore: lost.notBefore, notAfter: lost.notAfter });

    const listed = await fixture.get(`${fixture.root}/node-readoptions`, 'admin').expect(200);
    expect(listed.body).toEqual({
      items: [
        {
          nodeId: enrolled.nodeId,
          certificateSerial: lost.serial,
          certificateNotAfter: lost.notAfter.toISOString(),
          firstSeenAt: expect.any(String) as string,
          lastSeenAt: expect.any(String) as string,
        },
      ],
    });
    for (const actor of ['member', 'projectAdmin', 'outsider'] as const)
      await fixture.get(`${fixture.root}/node-readoptions`, actor).expect(404);

    const path = `${fixture.root}/nodes/${enrolled.nodeId}/readopt`;
    // The serial of the certificate the administrator reviewed goes with the proof (#545).
    const proof = { password: fixture.password.expose(), certificateSerial: lost.serial };
    await resetLimits();
    await fixture
      .post(path, 'admin', { ...proof, password: 'incorrect fixture password' })
      .expect(401);
    for (const certificateSerial of [undefined, '', lost.serial.toUpperCase(), `${lost.serial}0`]) {
      await resetLimits();
      await fixture.post(path, 'admin', { ...proof, certificateSerial }).expect(400);
    }
    for (const actor of ['member', 'projectAdmin', 'outsider'] as const) {
      await resetLimits();
      await fixture.post(path, actor, proof).expect(404);
    }
    await expect(authenticate.execute(presented)).rejects.toBeInstanceOf(NodeAuthenticationError);
    await resetLimits();
    const readopted = await fixture.post(path, 'admin', proof).expect(200);
    expect(readopted.body).toEqual({
      certificateSerial: lost.serial,
      certificateNotAfter: lost.notAfter.toISOString(),
    });

    // The same node comes back with the certificate it holds; the one the backup knew is revoked.
    await expect(authenticate.execute(presented)).resolves.toMatchObject({
      nodeId: enrolled.nodeId,
    });
    for (const certificate of registered)
      await expect(
        authenticate.execute({ ...presented, serial: certificate.serial }),
      ).rejects.toBeInstanceOf(NodeAuthenticationError);
    const events = await auditLog().findMany({
      where: { action: 'fleet.node.readopted', targetId: enrolled.nodeId },
    });
    expect(events.map((event) => [event.actorId, event.metadata])).toEqual([
      [
        fixture.actors.admin.id,
        {
          certificateSerial: lost.serial,
          certificateNotAfter: lost.notAfter.toISOString(),
          revokedSerials: registered.map((certificate) => certificate.serial),
        },
      ],
    ]);
    // Nothing waits any more: a second confirmation is refused, and the list is empty.
    await resetLimits();
    await fixture.post(path, 'admin', proof).expect(409);
    const after = await fixture.get(`${fixture.root}/node-readoptions`, 'admin').expect(200);
    expect(after.body).toEqual({ items: [] });
  });
  // #545: the administrator reviewed one certificate; another one, which may be a stolen one
  // presented again, replaced it before they confirmed. Nothing is adopted, and the request
  // that waits is the new one, to review again.
  it('adopts only the certificate the administrator reviewed', async () => {
    await resetLimits();
    const issued = await fixture
      .post(`${fixture.root}/join-tokens`, 'owner', { password: fixture.password.expose() })
      .expect(201);
    const enrolled = await fixture.app.get(EnrollNode).execute({
      joinToken: new Secret((issued.body as { token: string }).token),
      csrPem: await agentCsr(),
      facts: { hostname: 'edge-reviewed.example.com' },
      agentVersion: '0.1.0',
    });
    const authority = fixture.app.get(X509CertificateAuthority);
    const identity = { organizationId: fixture.organizationId, nodeId: enrolled.nodeId };
    const reviewed = await authority.issueNodeCertificate(await agentCsr(), identity);
    const replacing = await authority.issueNodeCertificate(await agentCsr(), identity);
    const readoptions = fixture.app.get(NodeReadoptions);
    const validity = (certificate: { notBefore: Date; notAfter: Date }) => ({
      notBefore: certificate.notBefore,
      notAfter: certificate.notAfter,
    });
    await readoptions.notice({ ...identity, serial: reviewed.serial }, validity(reviewed));
    const listed = await fixture.get(`${fixture.root}/node-readoptions`, 'admin').expect(200);
    expect((listed.body as { items: { certificateSerial: string }[] }).items).toEqual([
      expect.objectContaining({ certificateSerial: reviewed.serial }),
    ]);
    await readoptions.notice({ ...identity, serial: replacing.serial }, validity(replacing));

    const path = `${fixture.root}/nodes/${enrolled.nodeId}/readopt`;
    const proof = { password: fixture.password.expose(), certificateSerial: reviewed.serial };
    await resetLimits();
    const refused = await fixture.post(path, 'admin', proof).expect(409);
    expect(refused.body).toMatchObject({ code: 'readoption_changed' });
    const authenticate = fixture.app.get(AuthenticateNode);
    for (const serial of [reviewed.serial, replacing.serial])
      await expect(authenticate.execute({ ...identity, serial })).rejects.toBeInstanceOf(
        NodeAuthenticationError,
      );
    const waiting = await fixture.get(`${fixture.root}/node-readoptions`, 'admin').expect(200);
    expect(
      (waiting.body as { items: { nodeId: string; certificateSerial: string }[] }).items.filter(
        (item) => item.nodeId === enrolled.nodeId,
      ),
    ).toEqual([expect.objectContaining({ certificateSerial: replacing.serial })]);
    expect(
      await auditLog().count({
        where: { action: 'fleet.node.readopted', targetId: enrolled.nodeId },
      }),
    ).toBe(0);

    // Between the read and the adoption, the store adopts only the request it read: one replaced
    // meanwhile is refused there too, with nothing registered.
    const store = fixture.app.get<NodeReadoptionStore>(NODE_READOPTION_STORE);
    const transaction = fixture.app.get<FleetTransaction>(FLEET_TRANSACTION);
    const stale = await transaction.runTenant(fixture.organizationId, () =>
      store.find(fixture.organizationId, enrolled.nodeId),
    );
    if (!stale) throw new Error('no request waits');
    expect(stale.serial).toBe(replacing.serial);
    await readoptions.notice({ ...identity, serial: reviewed.serial }, validity(reviewed));
    await expect(
      transaction.runTenant(fixture.organizationId, () =>
        store.adopt(stale, '0192f0c0-0000-7000-8000-0000000005a5', new Date()),
      ),
    ).rejects.toMatchObject({ code: 'readoption_changed' });
    for (const serial of [reviewed.serial, replacing.serial])
      await expect(authenticate.execute({ ...identity, serial })).rejects.toBeInstanceOf(
        NodeAuthenticationError,
      );

    // The certificate reviewed again, unchanged, is adopted, and the audit names it.
    await resetLimits();
    const adopted = await fixture.post(path, 'admin', proof).expect(200);
    expect(adopted.body).toMatchObject({ certificateSerial: reviewed.serial });
    await expect(
      authenticate.execute({ ...identity, serial: reviewed.serial }),
    ).resolves.toMatchObject({ nodeId: enrolled.nodeId });
    const events = await auditLog().findMany({
      where: { action: 'fleet.node.readopted', targetId: enrolled.nodeId },
    });
    expect(events.map((event) => event.metadata)).toEqual([
      expect.objectContaining({ certificateSerial: reviewed.serial }),
    ]);
  });
});
