import { randomBytes, X509Certificate } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { Code, createClient } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import type { INestApplication } from '@nestjs/common';
import * as x509 from '@peculiar/x509';
import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { Secret } from '@shipkeep/domain';
import {
  type ActionRequest,
  ActionUpdateSchema,
  AgentGatewayService,
  type ConnectRequestSchema,
  DumpDatabaseSchema,
  EnsureNetworkSchema,
  OperationState,
  RestoreDatabaseSchema,
} from '@shipkeep/proto-ts';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';

import { DomainEventBus } from '../../platform/events/domain-event-bus';
import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { auditLog } from '../../testing/audit-log';
import { applyMigrations } from '../../testing/apply-migrations';
import { fleetDatabase, type FleetDatabase } from '../../testing/fleet-database';
import { POSTGRES_TEST_IMAGE } from '../../testing/postgres-image';
import { resetDatabase } from '../../testing/reset-database';

import { BackupSigner } from '../backups/application/backup-signer';

import { AgentActions } from './application/agent-actions';
import { IssueJoinToken } from './application/issue-join-token';
import type { CopyToSign } from './application/transfer-signing';
import {
  createCaCertificate,
  createNodeCertificate,
  generateEd25519KeyPair,
  importPrivateKey,
  importPublicKey,
  SIGNING_ALGORITHM,
  verifyCsr,
} from './infrastructure/ca/x509';
import { AppConfig } from '../../platform/config/app-config';
import { X509CertificateAuthority } from './infrastructure/ca/x509-certificate-authority';
import { AgentGateway } from './interface/agent-gateway';

const org = '0192f0c0-0000-7000-8000-0000000000ac';
const actor = { kind: 'user' as const, id: 'usr_test' };

async function* messages<T>(values: readonly T[]): AsyncGenerator<T> {
  for (const value of values) yield await Promise.resolve(value);
}

/** An input stream the test feeds frame by frame. */
function pushable<T>() {
  const items: T[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  return {
    push(item: T) {
      items.push(item);
      wake?.();
    },
    close() {
      closed = true;
      wake?.();
    },
    async *[Symbol.asyncIterator](): AsyncGenerator<T> {
      for (;;) {
        const next = items.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        if (closed) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    },
  };
}

async function requestCertificate() {
  const keys = await generateEd25519KeyPair();
  const csr = await x509.Pkcs10CertificateRequestGenerator.create({
    name: 'CN=forged-identity',
    signingAlgorithm: SIGNING_ALGORITHM,
    keys: {
      publicKey: await importPublicKey(keys.publicKeyPem),
      privateKey: await importPrivateKey(keys.privateKeyPem),
    },
  });
  return { key: keys.privateKeyPem, csrPem: csr.toString('pem') };
}

describe('agent gateway over real HTTP/2 TLS and PostgreSQL', () => {
  let app: INestApplication;
  let container: StartedPostgreSqlContainer | undefined;
  let db: FleetDatabase;
  let caPem: string;
  let baseUrl: string;
  const previousUrl = process.env['DATABASE_URL'];
  const rows = async (sql: string, values: readonly unknown[]) =>
    (await db.admin.query<Record<string, unknown>>(sql, [...values])).rows;
  const revoke = (nodeId: string) =>
    db.admin.query('UPDATE node_certificates SET revoked_at=now() WHERE node_id=$1', [nodeId]);

  function client(
    credentials?: { cert: string; key: string },
    trust = caPem,
    servername = 'localhost',
  ) {
    return createClient(
      AgentGatewayService,
      createGrpcTransport({
        baseUrl,
        nodeOptions: { ca: trust, servername, ...credentials },
        defaultTimeoutMs: 3000,
        idleConnectionTimeoutMs: 100,
      }),
    );
  }

  async function enroll(name: string) {
    const token = await app.get(IssueJoinToken).execute({ organizationId: org, actor });
    const request = await requestCertificate();
    const result = await client().enroll({
      joinToken: token.value.expose(),
      csrPem: request.csrPem,
      facts: { hostname: name },
      agentVersion: '0.1.0',
    });
    return { token, result, key: request.key, cert: result.certPem };
  }

  beforeAll(async () => {
    if (!previousUrl) container = await new PostgreSqlContainer(POSTGRES_TEST_IMAGE).start();
    const adminUrl = container?.getConnectionUri() ?? previousUrl ?? '';
    await resetDatabase(adminUrl);
    await applyMigrations(adminUrl, resolve(__dirname, '../../../prisma/migrations'));
    // The gateway runs on the restricted login, under the fleet row security (ADR 0015).
    db = await fleetDatabase(adminUrl);
    await db.createOrganization(org);
    process.env['DATABASE_URL'] = db.runtimeUrl;
    const path = join(await mkdtemp(join(tmpdir(), 'shipkeep-gateway-')), 'kek');
    await writeFile(path, randomBytes(32), { mode: 0o400 });
    process.env['SHIPKEEP_KEK_FILE'] = path;
    process.env['LOG_LEVEL'] = 'error';
    process.env['AGENT_GATEWAY_ADDR'] = '127.0.0.1:0';
    process.env['AGENT_GATEWAY_SERVER_NAME'] = 'localhost';
    // More enrollments than one network's default minute: its own spec tests that bound.
    process.env['AGENT_ENROLLMENTS_PER_MINUTE'] = '100';
    const { createApp } = await import('../../bootstrap.js');
    app = await createApp();
    await app.init();
    caPem = await app.get(X509CertificateAuthority).caCertificatePem();
    const gateway = app.get(AgentGateway);
    await gateway.start();
    const address = gateway.address();
    if (!address || typeof address === 'string') throw new Error('gateway has no TCP listener');
    baseUrl = `https://localhost:${String(address.port)}`;
  });

  afterAll(async () => {
    await app.close();
    await db.close();
    await container?.stop();
    if (previousUrl === undefined) Reflect.deleteProperty(process.env, 'DATABASE_URL');
    else process.env['DATABASE_URL'] = previousUrl;
  });

  it('enrolls without a client certificate, exposes the pinned CA fingerprint and rejects reuse', async () => {
    const enrolled = await enroll('tls-enroll');
    const cert = new X509Certificate(enrolled.cert);
    expect(cert.verify(new X509Certificate(caPem).publicKey)).toBe(true);
    expect(cert.subjectAltName).toBe(`URI:spiffe://shipkeep/${org}/node/${enrolled.result.nodeId}`);
    expect(enrolled.token.caFingerprint).toBe(
      await app.get(X509CertificateAuthority).caFingerprint(),
    );
    await expect(
      client().enroll({
        joinToken: enrolled.token.value.expose(),
        csrPem: (await requestCertificate()).csrPem,
      }),
    ).rejects.toMatchObject({ code: Code.InvalidArgument });
  });

  // ADR 0028, section 3: until the upgrade is checked, the database can still be put back.
  it('gives nothing to agents on hold, and records nothing, over the same certificates', async () => {
    const { key, cert, result } = await enroll('edge-held');
    const { createApp } = await import('../../bootstrap.js');
    const held = await createApp();
    const config = held.get(AppConfig);
    const read = config.get.bind(config);
    vi.spyOn(config, 'get').mockImplementation((name) =>
      name === 'SHIPKEEP_HOLD' ? true : read(name),
    );
    try {
      await held.init();
      await held.get(AgentGateway).start();
      const address = held.get(AgentGateway).address();
      if (!address || typeof address === 'string') throw new Error('gateway has no TCP listener');
      const before = await rows('SELECT count(*) AS events FROM audit_events', []);
      const agent = createClient(
        AgentGatewayService,
        createGrpcTransport({
          baseUrl: `https://localhost:${String(address.port)}`,
          nodeOptions: { ca: caPem, servername: 'localhost', cert, key },
          defaultTimeoutMs: 3000,
        }),
      );
      const refused = { code: Code.Unavailable, rawMessage: 'the control plane is being upgraded' };
      await expect(
        agent.renewCertificate({ csrPem: (await requestCertificate()).csrPem }),
      ).rejects.toMatchObject(refused);
      await expect(
        agent.enroll({ joinToken: 'x'.repeat(40), csrPem: '', facts: {}, agentVersion: '0.1.0' }),
      ).rejects.toMatchObject(refused);
      expect(await rows('SELECT count(*) AS events FROM audit_events', [])).toEqual(before);
      expect(
        await rows('SELECT count(*)::int AS serials FROM node_certificates WHERE node_id = $1', [
          result.nodeId,
        ]),
      ).toEqual([{ serials: 1 }]);
    } finally {
      await held.close();
    }
  });

  it('rejects missing certificates and spoofed identity headers on protected RPCs', async () => {
    await expect(
      client().renewCertificate(
        { csrPem: (await requestCertificate()).csrPem },
        { headers: { 'x-node-id': 'forged', 'x-client-cert': 'forged' } },
      ),
    ).rejects.toMatchObject({ code: Code.Unauthenticated });
  });

  it('consumes a join token once under concurrency without leaving orphaned nodes', async () => {
    const token = await app.get(IssueJoinToken).execute({ organizationId: org, actor });
    const request = await requestCertificate();
    const results = await Promise.allSettled(
      ['tls-race-a', 'tls-race-b'].map((hostname) =>
        client().enroll({
          joinToken: token.value.expose(),
          csrPem: request.csrPem,
          facts: { hostname },
        }),
      ),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(
      await rows(
        'SELECT n.id, count(c.id)::int AS certificates FROM nodes n LEFT JOIN node_certificates c ON c.node_id=n.id WHERE n.name = ANY($1) GROUP BY n.id',
        [['tls-race-a', 'tls-race-b']],
      ),
    ).toMatchObject([{ certificates: 1 }]);
  });

  it("refuses a server past its organization's quota with RESOURCE_EXHAUSTED, the token left unused (ADR 0037)", async () => {
    const limited = '0192f0c0-0000-7000-8000-0000000000ad';
    await db.createOrganization(limited);
    await db.admin.query(
      'INSERT INTO organization_quotas (organization_id, servers, updated_at) VALUES ($1, 1, now())',
      [limited],
    );
    const issue = app.get(IssueJoinToken);
    const first = await issue.execute({ organizationId: limited, actor });
    // A token issued below the limit, used once the limit is reached.
    const second = await issue.execute({ organizationId: limited, actor });
    const attempt = async (token: typeof first, hostname: string) =>
      client().enroll({
        joinToken: token.value.expose(),
        csrPem: (await requestCertificate()).csrPem,
        facts: { hostname },
      });
    await expect(attempt(first, 'quota-one')).resolves.toHaveProperty('nodeId');
    await expect(attempt(second, 'quota-two')).rejects.toMatchObject({
      code: Code.ResourceExhausted,
    });
    await expect(attempt(second, 'quota-two')).rejects.toMatchObject({
      code: Code.ResourceExhausted,
    });
    await expect(issue.execute({ organizationId: limited, actor })).rejects.toMatchObject({
      code: 'quota_exceeded',
      details: { quota: 'servers', limit: 1, used: 1 },
    });
    expect(await rows('SELECT name FROM nodes WHERE organization_id=$1', [limited])).toEqual([
      { name: 'quota-one' },
    ]);
    expect(await rows('SELECT used_at FROM join_tokens WHERE id=$1', [second.id])).toEqual([
      { used_at: null },
    ]);
    // Refused twice, audited once, in the organization's log.
    expect(
      await auditLog().findMany({
        where: { organizationId: limited, action: 'quota.exceeded' },
        select: { actorKind: true, metadata: true },
      }),
    ).toEqual([{ actorKind: 'system', metadata: { quota: 'servers', limit: 1, used: 1 } }]);
    // Another organization is not affected: the tests around enroll in theirs.
  });

  it('rolls back enrollment and preserves the join token if audit delivery fails', async () => {
    const token = await app.get(IssueJoinToken).execute({ organizationId: org, actor });
    const request = await requestCertificate();
    const unsubscribe = app
      .get(DomainEventBus)
      .subscribe(() => Promise.reject(new Error('injected audit failure')));
    try {
      await expect(
        client().enroll({
          joinToken: token.value.expose(),
          csrPem: request.csrPem,
          facts: { hostname: 'tls-audit-failure' },
        }),
      ).rejects.toMatchObject({ code: Code.Internal });
    } finally {
      unsubscribe();
    }
    expect(await rows('SELECT id FROM nodes WHERE name=$1', ['tls-audit-failure'])).toHaveLength(0);
    expect(await rows('SELECT used_at FROM join_tokens WHERE id=$1', [token.id])).toEqual([
      { used_at: null },
    ]);
    await expect(
      client().enroll({
        joinToken: token.value.expose(),
        csrPem: request.csrPem,
        facts: { hostname: 'tls-audit-failure' },
      }),
    ).resolves.toHaveProperty('nodeId');
  });

  it('authenticates streaming methods and accepts a matching Hello', async () => {
    const enrolled = await enroll('tls-stream-auth');
    const input = [
      {
        msg: {
          case: 'hello' as const,
          value: { nodeId: enrolled.result.nodeId, leaseEpoch: enrolled.result.leaseEpoch },
        },
      },
    ];
    await expect(
      client().connect(messages(input))[Symbol.asyncIterator]().next(),
    ).rejects.toMatchObject({
      code: Code.Unauthenticated,
    });
    await expect(
      client(enrolled).connect(messages(input))[Symbol.asyncIterator]().next(),
    ).resolves.toMatchObject({ value: { msg: { case: 'welcome' } } });
    await expect(
      client().execStream(messages([]))[Symbol.asyncIterator]().next(),
    ).rejects.toMatchObject({
      code: Code.Unauthenticated,
    });
    // An authenticated agent still names a session opened for it (SPEC 3.1).
    const unknownSession = {
      frame: {
        case: 'open' as const,
        value: { sessionId: '019d0000-0000-7000-8000-000000000000' },
      },
    };
    await expect(
      client(enrolled)
        .execStream(messages([unknownSession]))
        [Symbol.asyncIterator]()
        .next(),
    ).rejects.toMatchObject({ code: Code.NotFound });
  });

  it('rejects forged Hello identities, stale epochs and out-of-order frames', async () => {
    const enrolled = await enroll('tls-stream-validation');
    const current = client(enrolled);
    for (const value of [
      { nodeId: 'forged', leaseEpoch: enrolled.result.leaseEpoch },
      { nodeId: enrolled.result.nodeId, leaseEpoch: enrolled.result.leaseEpoch + 1n },
    ]) {
      await expect(
        current
          .connect(messages([{ msg: { case: 'hello', value } }]))
          [Symbol.asyncIterator]()
          .next(),
      ).rejects.toMatchObject({ code: Code.FailedPrecondition });
    }
    await expect(
      current
        .connect(messages([{ msg: { case: 'heartbeat', value: {} } }]))
        [Symbol.asyncIterator]()
        .next(),
    ).rejects.toMatchObject({ code: Code.FailedPrecondition });
    const hello = {
      msg: {
        case: 'hello' as const,
        value: { nodeId: enrolled.result.nodeId, leaseEpoch: enrolled.result.leaseEpoch },
      },
    };
    const repeated = current.connect(messages([hello, hello]))[Symbol.asyncIterator]();
    await expect(repeated.next()).resolves.toMatchObject({ value: { msg: { case: 'welcome' } } });
    await expect(repeated.next()).rejects.toMatchObject({ code: Code.InvalidArgument });
  });

  it('disconnects a silent stream promptly after certificate revocation', async () => {
    const enrolled = await enroll('tls-live-revocation');
    const abort = new AbortController();
    async function* input() {
      yield {
        msg: {
          case: 'hello' as const,
          value: { nodeId: enrolled.result.nodeId, leaseEpoch: enrolled.result.leaseEpoch },
        },
      };
      await new Promise<void>((resolve) => {
        if (abort.signal.aborted) resolve();
        else
          abort.signal.addEventListener(
            'abort',
            () => {
              resolve();
            },
            { once: true },
          );
      });
    }
    try {
      const stream = client(enrolled)
        .connect(input(), { signal: abort.signal })
        [Symbol.asyncIterator]();
      await expect(stream.next()).resolves.toMatchObject({ value: { msg: { case: 'welcome' } } });
      const closed = stream.next();
      await revoke(enrolled.result.nodeId);
      await expect(closed).rejects.toMatchObject({ code: Code.Unauthenticated });
    } finally {
      abort.abort();
    }
  });

  it('accepts streaming deadlines above the unary limit and replaces duplicate connections', async () => {
    const enrolled = await enroll('tls-stream-replacement');
    const abort = new AbortController();
    async function* input() {
      yield {
        msg: {
          case: 'hello' as const,
          value: { nodeId: enrolled.result.nodeId, leaseEpoch: enrolled.result.leaseEpoch },
        },
      };
      await new Promise<void>((resolve) => {
        if (abort.signal.aborted) resolve();
        else
          abort.signal.addEventListener(
            'abort',
            () => {
              resolve();
            },
            { once: true },
          );
      });
    }
    try {
      const first = client(enrolled)
        .connect(input(), { signal: abort.signal, timeoutMs: 60_000 })
        [Symbol.asyncIterator]();
      await expect(first.next()).resolves.toMatchObject({ value: { msg: { case: 'welcome' } } });
      const closed = expect(first.next()).rejects.toMatchObject({ code: Code.Aborted });
      const second = client(enrolled)
        .connect(input(), { signal: abort.signal })
        [Symbol.asyncIterator]();
      await expect(second.next()).resolves.toMatchObject({ value: { msg: { case: 'welcome' } } });
      await closed;
    } finally {
      abort.abort();
    }
  });

  it('renews with mTLS and rejects the old serial even over the same connection', async () => {
    const enrolled = await enroll('tls-renew');
    const current = client(enrolled);
    const request = await requestCertificate();
    const renewed = await current.renewCertificate({ csrPem: request.csrPem });
    expect(new X509Certificate(renewed.certPem).subject).toBe(`CN=${enrolled.result.nodeId}`);
    await expect(current.renewCertificate({ csrPem: request.csrPem })).rejects.toMatchObject({
      code: Code.Unauthenticated,
    });
    await expect(
      client({ cert: renewed.certPem, key: request.key }).renewCertificate({
        csrPem: request.csrPem,
      }),
    ).resolves.toHaveProperty('certPem');
  });

  it('checks the revocation list on every call, not only at the TLS handshake', async () => {
    const enrolled = await enroll('tls-revoked');
    const current = client(enrolled);
    // A bad CSR exercises authentication but leaves the certificate current.
    await expect(current.renewCertificate({ csrPem: 'bad CSR' })).rejects.toMatchObject({
      code: Code.InvalidArgument,
    });
    await revoke(enrolled.result.nodeId);
    await expect(current.renewCertificate({ csrPem: 'bad CSR' })).rejects.toMatchObject({
      code: Code.Unauthenticated,
    });
  });

  it('rejects a CA-signed certificate that was never registered', async () => {
    const request = await requestCertificate();
    const issued = await app.get(X509CertificateAuthority).issueNodeCertificate(request.csrPem, {
      organizationId: org,
      nodeId: '0192f0c0-0000-7000-8000-0000000000dd',
    });
    await expect(
      client({ cert: issued.certificatePem, key: request.key }).renewCertificate({
        csrPem: request.csrPem,
      }),
    ).rejects.toMatchObject({ code: Code.Unauthenticated });
  });

  // #487: after a restore from a backup older than a renewal, the agent presents a certificate the
  // CA signed and the restored registry never saw.
  it('records a CA-signed certificate of a node that its registry lost, and still refuses it', async () => {
    const enrolled = await enroll('tls-readopt');
    const nodeId = enrolled.result.nodeId;
    const request = await requestCertificate();
    const lost = await app
      .get(X509CertificateAuthority)
      .issueNodeCertificate(request.csrPem, { organizationId: org, nodeId });
    // The agent retries: each attempt is refused, and the request is audited once.
    for (const attempt of [1, 2])
      await expect(
        client({ cert: lost.certificatePem, key: request.key }).renewCertificate({
          csrPem: request.csrPem,
        }),
        `attempt ${String(attempt)}`,
      ).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(await rows('SELECT serial FROM node_readoptions WHERE node_id=$1', [nodeId])).toEqual([
      { serial: lost.serial },
    ]);
    expect(
      await rows(
        "SELECT actor_id FROM audit_events WHERE target_id=$1 AND action='fleet.node.readoption_requested'",
        [nodeId],
      ),
    ).toEqual([{ actor_id: nodeId }]);
    // The registered certificate still works, and nothing about it changed.
    await expect(
      client({ cert: enrolled.cert, key: enrolled.key }).renewCertificate({ csrPem: 'bad CSR' }),
    ).rejects.toMatchObject({ code: Code.InvalidArgument });
  });

  it('records no re-adoption for a revoked serial, a removed node or another organization', async () => {
    const ca = app.get(X509CertificateAuthority);
    const refused = async (cert: string, key: string) =>
      expect(client({ cert, key }).renewCertificate({ csrPem: 'bad CSR' })).rejects.toMatchObject({
        code: Code.Unauthenticated,
      });
    // A known serial that was revoked stays refused: revocation holds.
    const revoked = await enroll('tls-readopt-revoked');
    await revoke(revoked.result.nodeId);
    await refused(revoked.cert, revoked.key);
    // A removed node gets no new certificate, even one the CA signed.
    const removed = await enroll('tls-readopt-removed');
    await db.admin.query("UPDATE nodes SET status='removed' WHERE id=$1", [removed.result.nodeId]);
    const forRemoved = await requestCertificate();
    await refused(
      (
        await ca.issueNodeCertificate(forRemoved.csrPem, {
          organizationId: org,
          nodeId: removed.result.nodeId,
        })
      ).certificatePem,
      forRemoved.key,
    );
    // A certificate naming another organization finds no such node there.
    const other = '0192f0c0-0000-7000-8000-0000000000ef';
    await db.createOrganization(other);
    const elsewhere = await requestCertificate();
    await refused(
      (
        await ca.issueNodeCertificate(elsewhere.csrPem, {
          organizationId: other,
          nodeId: revoked.result.nodeId,
        })
      ).certificatePem,
      elsewhere.key,
    );
    expect(
      await rows('SELECT node_id FROM node_readoptions WHERE node_id = ANY($1::uuid[])', [
        [revoked.result.nodeId, removed.result.nodeId],
      ]),
    ).toEqual([]);
  });

  it('rejects a rogue CA even when the certificate copies a registered node identity and serial', async () => {
    const enrolled = await enroll('tls-rogue-ca');
    const request = await requestCertificate();
    const rogue = await generateEd25519KeyPair();
    const cert = await createNodeCertificate({
      caCertificatePem: await createCaCertificate(rogue, new Date()),
      caPrivateKeyPem: rogue.privateKeyPem,
      nodePublicKey: await verifyCsr(request.csrPem),
      nodeId: enrolled.result.nodeId,
      spiffeId: `spiffe://shipkeep/${org}/node/${enrolled.result.nodeId}`,
      notBefore: new Date(),
      notAfter: new Date(Date.now() + 864e5),
      serial: new X509Certificate(enrolled.cert).serialNumber,
    });
    await expect(
      client({ cert, key: request.key }).renewCertificate({ csrPem: request.csrPem }),
    ).rejects.toMatchObject({ code: Code.Unauthenticated });
  });

  it('requires a trusted server CA and matching hostname before enrollment', async () => {
    await expect(client(undefined, '', 'localhost').enroll({})).rejects.toBeDefined();
    await expect(client(undefined, caPem, 'rogue.example.com').enroll({})).rejects.toBeDefined();
  });

  it('bounds incoming messages and does not reflect malformed CSR contents', async () => {
    const token = await app.get(IssueJoinToken).execute({ organizationId: org, actor });
    await expect(
      client().enroll({ joinToken: token.value.expose(), csrPem: 'x'.repeat(70_000) }),
    ).rejects.toMatchObject({ code: Code.ResourceExhausted });
    await expect(
      client().enroll({ joinToken: token.value.expose(), csrPem: 'sensitive-invalid-csr' }),
    ).rejects.toMatchObject({
      code: Code.InvalidArgument,
      rawMessage: 'invalid certificate request',
    });
  });

  it('signs parts for the node that runs the copy, and for no other', async () => {
    const [owner, other] = [await enroll('copies-owner'), await enroll('copies-other')];
    const actions = app.get(AgentActions);
    const queue = async (key: string, action: ActionRequest['action'], askedAt = Date.now()) =>
      (
        await actions.enqueue(
          {
            organizationId: org,
            nodeId: owner.result.nodeId,
            idempotencyKey: key,
            action,
            deadline: new Date(askedAt + 60_000),
            actor: { kind: 'system' },
          },
          new Date(askedAt),
        )
      ).id;
    const dump = {
      case: 'dumpDatabase' as const,
      value: create(DumpDatabaseSchema, { containerId: 'sk-db-r1-0', database: 'app' }),
    };
    const copy = await queue('test:dump', dump);
    const network = await queue('test:not-a-copy', {
      case: 'ensureNetwork',
      value: create(EnsureNetworkSchema, { name: 'sk-test' }),
    });
    const late = await queue('test:late', dump, Date.now() - 61_000);
    const ask = (actionId: string, credentials?: { cert: string; key: string }, change = {}) =>
      client(credentials).signTransfer({ actionId, firstPart: 1, count: 2, ...change });
    // No backup asked for it: nothing is signed, even for the copy's own node.
    await expect(ask(copy, owner)).rejects.toMatchObject({ code: Code.NotFound });

    const signed: CopyToSign[] = [];
    // In place of the backups' own signer, which knows no such backup.
    vi.spyOn(app.get(BackupSigner), 'sign').mockImplementation((asked) => {
      signed.push(asked);
      return Promise.resolve(
        [asked.firstPart, asked.firstPart + 1].map((number) => ({
          number,
          url: new Secret(`https://s3.example.com/backups/a?partNumber=${String(number)}`),
        })),
      );
    });
    const answer = await ask(copy, owner);
    expect(answer.parts.map(({ number, url }) => [number, url])).toEqual([
      [1, 'https://s3.example.com/backups/a?partNumber=1'],
      [2, 'https://s3.example.com/backups/a?partNumber=2'],
    ]);
    expect(answer.validFor?.seconds).toBe(900n);
    expect(signed).toMatchObject([
      { organizationId: org, nodeId: owner.result.nodeId, actionId: copy, kind: 'dumpDatabase' },
    ]);
    // Another server's copy, an action that copies nothing, one past its deadline and one that
    // does not exist get the same answer, and none reaches the signer.
    for (const [actionId, credentials] of [
      [copy, other],
      [network, owner],
      [late, owner],
      ['0192f0c0-0000-7000-8000-0000000000ff', owner],
    ] as const)
      await expect(ask(actionId, credentials)).rejects.toMatchObject({
        code: Code.NotFound,
        rawMessage: 'transfer not found',
      });
    for (const change of [{ firstPart: 0 }, { firstPart: 10_000 }, { count: 33 }])
      await expect(ask(copy, owner, change)).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(ask(copy)).rejects.toMatchObject({ code: Code.Unauthenticated });
    // Once it ended, its URLs are not renewed.
    await actions.record(
      { organizationId: org, nodeId: owner.result.nodeId, serial: '' },
      create(ActionUpdateSchema, { actionId: copy, state: OperationState.FAILED }),
    );
    await expect(ask(copy, owner)).rejects.toMatchObject({ code: Code.NotFound });
    await revoke(owner.result.nodeId);
    await expect(ask(copy, owner)).rejects.toMatchObject({ code: Code.Unauthenticated });
    expect(signed).toHaveLength(1);
  });

  it('delivers queued actions on every stream until the agent reports a final state', async () => {
    const enrolled = await enroll('tls-actions');
    const nodeId = enrolled.result.nodeId;
    const queued = await app.get(AgentActions).enqueue({
      organizationId: org,
      nodeId,
      idempotencyKey: 'test:network',
      action: { case: 'ensureNetwork', value: create(EnsureNetworkSchema, { name: 'sk-test' }) },
      deadline: new Date(Date.now() + 60_000),
      actor: { kind: 'system' },
    });
    const hello = {
      msg: { case: 'hello' as const, value: { nodeId, leaseEpoch: enrolled.result.leaseEpoch } },
    };
    const open = () => {
      const input = pushable<MessageInitShape<typeof ConnectRequestSchema>>();
      const abort = new AbortController();
      input.push(hello);
      const frames = client(enrolled)
        .connect(input, { signal: abort.signal, timeoutMs: 30_000 })
        [Symbol.asyncIterator]();
      return { input, abort, frames };
    };
    const nextAction = async (
      frames: AsyncIterator<{ msg: { case?: string; value?: unknown } }>,
    ) => {
      for (;;) {
        const frame = await frames.next();
        if (frame.done) throw new Error('stream ended before an action');
        if (frame.value.msg.case === 'actionRequest')
          return frame.value.msg.value as {
            actionId: string;
            idempotencyKey: string;
            action: { case: string };
          };
      }
    };

    // Delivered, then the connection drops without any update.
    const first = open();
    const delivered = await nextAction(first.frames);
    expect(delivered).toMatchObject({
      actionId: queued.id,
      idempotencyKey: 'test:network',
      action: { case: 'ensureNetwork' },
    });
    first.abort.abort();

    // A new stream redelivers it; the final update completes it.
    const second = open();
    expect((await nextAction(second.frames)).actionId).toBe(queued.id);
    for (const state of [OperationState.RUNNING, OperationState.SUCCEEDED])
      second.input.push({
        msg: {
          case: 'actionUpdate' as const,
          value: { actionId: queued.id, state, step: 'create' },
        },
      });
    const row = async () =>
      (
        await db.admin.query<{ state: string; step: string }>(
          'SELECT state, step FROM agent_actions WHERE id=$1',
          [queued.id],
        )
      ).rows.at(0);
    for (let attempt = 0; attempt < 50 && (await row())?.state !== 'succeeded'; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await row()).toEqual({ state: 'succeeded', step: 'create' });
    second.abort.abort();

    const events = await auditLog().findMany({
      where: { targetId: queued.id },
      orderBy: { id: 'asc' },
    });
    expect(events.map((event) => event.action)).toEqual([
      'fleet.action.queued',
      'fleet.action.succeeded',
    ]);
    // The same key never queues a second action, and a late update never reopens a final one.
    await expect(
      app.get(AgentActions).enqueue({
        organizationId: org,
        nodeId,
        idempotencyKey: 'test:network',
        action: { case: 'ensureNetwork', value: create(EnsureNetworkSchema, { name: 'sk-test' }) },
        deadline: new Date(Date.now() + 60_000),
        actor: { kind: 'system' },
      }),
    ).resolves.toEqual({ id: queued.id, created: false });
    const payload = await db.admin.query<{ payload_enc: Buffer }>(
      'SELECT payload_enc FROM agent_actions WHERE id=$1',
      [queued.id],
    );
    expect(payload.rows[0]?.payload_enc.toString('latin1')).not.toContain('sk-test');
  });

  it('tells a server to give up a copy, on every stream until it ends, and nothing else', async () => {
    const enrolled = await enroll('tls-cancel');
    const { nodeId, leaseEpoch } = enrolled.result;
    const actions = app.get(AgentActions);
    const queue = async (key: string, action: ActionRequest['action']) =>
      (
        await actions.enqueue({
          organizationId: org,
          nodeId,
          idempotencyKey: key,
          action,
          deadline: new Date(Date.now() + 60_000),
          actor: { kind: 'system' },
        })
      ).id;
    const target = { containerId: 'sk-db-r1-0', database: 'app' };
    const dump = await queue('cancel:dump', {
      case: 'dumpDatabase',
      value: create(DumpDatabaseSchema, target),
    });
    const others = [
      await queue('cancel:restore', {
        case: 'restoreDatabase',
        value: create(RestoreDatabaseSchema, target),
      }),
      await queue('cancel:network', {
        case: 'ensureNetwork',
        value: create(EnsureNetworkSchema, { name: 'sk-test' }),
      }),
    ];
    const cancel = (id: string, now: Date) =>
      app.get(PrismaUnitOfWork).runTenant(org, () => actions.cancel(org, id, now));
    const asked = new Date();
    for (const id of [dump, ...others]) {
      await cancel(id, asked);
      await cancel(id, new Date(asked.getTime() + 1000));
    }
    const marked = async () =>
      (
        await db.admin.query<{ id: string; at: Date }>(
          'SELECT id, cancel_requested_at AS at FROM agent_actions WHERE cancel_requested_at IS NOT NULL',
        )
      ).rows;
    expect(await marked()).toEqual([{ id: dump, at: asked }]);
    // Another organization's, or another server's, hears nothing of it.
    const identity = { organizationId: org, nodeId, serial: '' };
    const sent = new Set([dump, ...others]);
    expect(await actions.givenUp(identity, sent)).toEqual([dump]);
    expect(await actions.givenUp(identity, new Set(others))).toEqual([]);
    const elsewhere = (await enroll('tls-cancel-other')).result.nodeId;
    expect(await actions.givenUp({ ...identity, nodeId: elsewhere }, sent)).toEqual([]);

    for (let stream = 0; stream < 2; stream++) {
      const input = pushable<MessageInitShape<typeof ConnectRequestSchema>>();
      const abort = new AbortController();
      input.push({ msg: { case: 'hello', value: { nodeId, leaseEpoch } } });
      const seen: string[] = [];
      for await (const { msg } of client(enrolled).connect(input, {
        signal: abort.signal,
        timeoutMs: 30_000,
      })) {
        if (msg.case === 'actionRequest') seen.push(msg.value.actionId);
        if (msg.case !== 'cancelAction') continue;
        expect(msg.value.actionId).toBe(dump);
        break;
      }
      abort.abort();
      // What it is told to give up is an action that it already has.
      expect(seen).toContain(dump);
    }
    await actions.record(
      identity,
      create(ActionUpdateSchema, { actionId: dump, state: OperationState.COMPENSATED }),
    );
    expect(await actions.givenUp(identity, sent)).toEqual([]);
    await cancel(dump, new Date());
    expect(await marked()).toEqual([{ id: dump, at: asked }]);
  });
});
