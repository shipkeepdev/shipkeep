import { ConflictError, type DomainEvent, dpaAcceptanceRequired, Secret } from '@shipkeep/domain';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import type { LegalAcceptances } from '../../legal/application/legal-acceptances';
import { quotaWorld } from '../../../testing/memory-quotas';
import { OrganizationQuotas } from '../../quotas/application/organization-quotas';
import { QuotaLimits } from '../../quotas/application/quota-limits';
import { QuotaRefusals } from '../../quotas/application/quota-refusals';
import { UNLIMITED } from '../../quotas/domain/quota';
import { JoinTokenRejectedError } from '../domain/join-token';
import type { PairingCandidate } from '../domain/server-pairing';
import {
  DEFAULT_WIREGUARD_POOL,
  parseWireGuardPool,
  type WireGuardRangeMode,
} from '../domain/wireguard';

import { EnrollNode } from './enroll-node';
import {
  FAKE_CSR,
  FakeCertificateAuthority,
  FakeConfirmationKeys,
  MemoryJoinTokenStore,
  MemoryNodeStore,
  MemoryWireGuardStore,
  RecordingTransaction,
} from './fakes.spec-helpers';
import { IssueJoinToken } from './issue-join-token';
import { WireGuardAddresses } from './wireguard-addresses';

const org = '0192f0c0-0000-7000-8000-0000000000aa';
const actor = { kind: 'user' as const, id: 'usr_1', ip: '203.0.113.5' };

function setup(
  servers: number | null = null,
  mode: WireGuardRangeMode = 'unique',
  legal: Pick<LegalAcceptances, 'requireOrganization'> = {
    requireOrganization: () => Promise.resolve(),
  },
) {
  const bus = new DomainEventBus();
  const published: DomainEvent[] = [];
  bus.subscribe((e) => {
    published.push(e);
    return Promise.resolve();
  });
  const tokens = new MemoryJoinTokenStore();
  const nodes = new MemoryNodeStore();
  const ca = new FakeCertificateAuthority();
  const transaction = new RecordingTransaction();
  // The organization's quota of servers (ADR 0037), counted on the nodes enrolled here.
  const world = quotaWorld({ organization: { ...UNLIMITED, servers } });
  const quotaStore = {
    ...world.store,
    serversInUse: (organizationId: string) =>
      Promise.resolve(
        nodes.nodes.filter(
          (node) => node.organizationId === organizationId && node.status !== 'removed',
        ).length,
      ),
  };
  const quotas = new OrganizationQuotas(
    new QuotaLimits(world.settings, quotaStore, world.transaction),
    quotaStore,
    world.transaction,
    bus,
  );
  const refusals = new QuotaRefusals(world.windows, world.transaction, bus);
  const issue = new IssueJoinToken(tokens, ca, bus, transaction, quotas);
  const wireguard = new MemoryWireGuardStore(nodes);
  const pool = parseWireGuardPool(DEFAULT_WIREGUARD_POOL);
  if (!pool) throw new Error('no pool');
  const addresses = new WireGuardAddresses(wireguard, pool, bus, mode);
  /** The servers an administrator accepted (ADR 0043), by the join token each was given. */
  const accepted = new Map<string, PairingCandidate>();
  const enroll = new EnrollNode(
    tokens,
    nodes,
    ca,
    new FakeConfirmationKeys(),
    bus,
    transaction,
    addresses,
    quotas,
    refusals,
    legal as LegalAcceptances,
    { byToken: (_organizationId, id) => Promise.resolve(accepted.get(id)) },
  );
  return {
    bus,
    published,
    tokens,
    nodes,
    ca,
    issue,
    enroll,
    transaction,
    wireguard,
    world,
    accepted,
  };
}

describe('IssueJoinToken', () => {
  it('stores only the hash, returns the value once and audits the issuance', async () => {
    const { tokens, issue, published } = setup();
    const now = new Date('2026-11-03T12:00:00Z');
    const result = await issue.execute({ organizationId: org, actor }, now);

    expect(result.value.expose()).toHaveLength(43);
    expect(result.expiresAt.getTime()).toBe(now.getTime() + 15 * 60_000);
    expect(result.caFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    const stored = tokens.records.get(result.id);
    expect(stored?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify([...tokens.records.values()])).not.toContain(result.value.expose());
    expect(published.map((e) => e.type)).toEqual(['fleet.join_token.issued']);
    expect(published[0]?.target).toEqual({ type: 'join_token', id: result.id });
    expect(JSON.stringify(published)).not.toContain(result.value.expose());
  });
});

describe('the DPA of the organization (ADR 0037, section 9, #711)', () => {
  it('enrolls no server while its DPA waits, from a token issued before, and leaves it unused', async () => {
    const dpa = { document: 'dpa', url: 'https://legal.example.com/dpa/2', version: '2' } as const;
    let waiting = true;
    const asked: string[] = [];
    const { issue, enroll, nodes, tokens } = setup(null, 'unique', {
      requireOrganization: (organizationId) => {
        asked.push(organizationId);
        return waiting ? Promise.reject(dpaAcceptanceRequired(dpa)) : Promise.resolve();
      },
    });
    const token = await issue.execute({ organizationId: org, actor });
    const attempt = () =>
      enroll.execute({
        joinToken: token.value,
        csrPem: FAKE_CSR,
        facts: { hostname: 'held' },
        agentVersion: '0.1.0',
      });
    await expect(attempt()).rejects.toMatchObject({ code: 'dpa_acceptance_required' });
    expect(asked).toEqual([org]);
    expect(nodes.nodes).toEqual([]);
    expect([...tokens.records.values()].every((row) => row.usedAt === null)).toBe(true);
    // Accepted: the same token enrolls.
    waiting = false;
    await expect(attempt()).resolves.toHaveProperty('nodeId');
    expect(nodes.nodes).toHaveLength(1);
  });
});

describe('the servers quota (ADR 0037)', () => {
  const enrollWith = (
    enroll: EnrollNode,
    token: { value: Secret },
    hostname: string,
  ): ReturnType<EnrollNode['execute']> =>
    enroll.execute({
      joinToken: token.value,
      csrPem: FAKE_CSR,
      facts: { hostname },
      agentVersion: '0.1.0',
    });

  it('issues join tokens and enrolls below the limit, and refuses both at it', async () => {
    const { issue, enroll, nodes, published } = setup(2);
    const first = await issue.execute({ organizationId: org, actor });
    // Tokens are not servers: three may wait for two places.
    const second = await issue.execute({ organizationId: org, actor });
    const third = await issue.execute({ organizationId: org, actor });
    await enrollWith(enroll, first, 'one');
    await enrollWith(enroll, second, 'two');
    await expect(enrollWith(enroll, third, 'three')).rejects.toMatchObject({
      code: 'quota_exceeded',
      details: { quota: 'servers', limit: 2, used: 2 },
    });
    await expect(issue.execute({ organizationId: org, actor })).rejects.toMatchObject({
      code: 'quota_exceeded',
      details: { quota: 'servers', limit: 2, used: 2 },
    });
    expect(nodes.nodes).toHaveLength(2);
    // The enrollment's refusal is audited once in the hour, as the system's.
    await expect(enrollWith(enroll, third, 'three')).rejects.toMatchObject({
      code: 'quota_exceeded',
    });
    const refusals = published.filter((event) => event.type === 'quota.exceeded');
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({
      organizationId: org,
      actor: { kind: 'system' },
      payload: { quota: 'servers', limit: 2, used: 2 },
    });
  });

  it('counts no removed server, and never touches one that runs', async () => {
    const { issue, enroll, nodes } = setup(1);
    await enrollWith(enroll, await issue.execute({ organizationId: org, actor }), 'one');
    await expect(issue.execute({ organizationId: org, actor })).rejects.toMatchObject({
      code: 'quota_exceeded',
    });
    expect(nodes.nodes.map((node) => node.status)).toEqual(['enrolling']);
    const removed = nodes.nodes.at(0);
    if (!removed) throw new Error('no node');
    nodes.nodes[0] = { ...removed, status: 'removed' };
    await enrollWith(enroll, await issue.execute({ organizationId: org, actor }), 'two');
  });

  it('gives the name of a removed server again, and of no other', async () => {
    const { issue, enroll, nodes } = setup();
    const token = () => issue.execute({ organizationId: org, actor });
    await enrollWith(enroll, await token(), 'one');
    await expect(enrollWith(enroll, await token(), 'one')).rejects.toMatchObject({
      code: 'node_name_taken',
    });
    const removed = nodes.nodes.at(0);
    if (!removed) throw new Error('no node');
    nodes.nodes[0] = { ...removed, status: 'removed' };
    await enrollWith(enroll, await token(), 'one');
    expect(nodes.nodes.map(({ name, status }) => [name, status])).toEqual([
      ['one', 'removed'],
      ['one', 'enrolling'],
    ]);
  });

  it('serializes the enrollments of one organization on the quota, and checks nothing unlimited', async () => {
    const limited = setup(5);
    await enrollWith(
      limited.enroll,
      await limited.issue.execute({ organizationId: org, actor }),
      'one',
    );
    expect(limited.world.locks).toEqual([`${org}:servers`]);
    const unlimited = setup();
    for (const name of ['a', 'b', 'c'])
      await enrollWith(
        unlimited.enroll,
        await unlimited.issue.execute({ organizationId: org, actor }),
        name,
      );
    expect(unlimited.world.locks).toEqual([]);
  });
});

describe('EnrollNode', () => {
  // ADR 0033: the organization's /24 with its first node, then the lowest free host per node.
  it("gives each node an address in its organization's WireGuard range, and keeps its key", async () => {
    const { issue, enroll, nodes, published, wireguard } = setup();
    const key = Buffer.alloc(32, 9).toString('base64');
    const enrolled = [];
    for (const [hostname, wireguardPublicKey] of [
      ['first', key],
      ['second', ''],
    ] as const) {
      const token = await issue.execute({ organizationId: org, actor });
      enrolled.push(
        await enroll.execute({
          joinToken: token.value,
          csrPem: FAKE_CSR,
          facts: { hostname },
          agentVersion: '0.1.0',
          wireguardPublicKey,
        }),
      );
    }
    expect(enrolled.map((result) => result.wireguardIp)).toEqual(['10.210.0.1', '10.210.0.2']);
    expect(nodes.nodes.map((node) => [node.wireguardIp, node.wireguardPublicKey])).toEqual([
      ['10.210.0.1', key],
      ['10.210.0.2', null],
    ]);
    expect(wireguard.ranges_.get(org)).toBe('10.210.0.0/24');
    // Ranges are given under the installation's lock, addresses under the organization's.
    expect(wireguard.locks).toEqual(['ranges', `addresses:${org}`, `addresses:${org}`]);
    const assigned = published.filter((event) => event.type === 'fleet.wireguard_range.assigned');
    expect(assigned.map((event) => event.payload)).toEqual([{ network: '10.210.0.0/24' }]);
    const enrolledEvents = published.filter((event) => event.type === 'fleet.node.enrolled');
    expect(enrolledEvents.map((event) => event.payload['wireguardIp'])).toEqual([
      '10.210.0.1',
      '10.210.0.2',
    ]);
  });

  // ADR 0037: the first node's networks choose its organization's range, in both modes.
  it('gives the organization a range apart from the networks its first node reports', async () => {
    const { issue, enroll, wireguard, published } = setup();
    const enrollWith = async (organizationId: string, privatePrefixes?: readonly string[]) => {
      const token = await issue.execute({ organizationId, actor });
      return enroll.execute({
        joinToken: token.value,
        csrPem: FAKE_CSR,
        facts: { hostname: `node-${String(wireguard.ranges_.size)}` },
        agentVersion: '0.1.0',
        ...(privatePrefixes ? { privatePrefixes } : {}),
      });
    };
    expect((await enrollWith(org, ['10.210.0.0/24', '192.168.1.0/24'])).wireguardIp).toBe(
      '10.210.1.1',
    );
    // A later node's networks change nothing: the range never moves.
    expect((await enrollWith(org, ['10.210.1.0/24'])).wireguardIp).toBe('10.210.1.2');
    // Every free range overlaps: the lowest free one, and that node's mesh stays down.
    const other = '0192f0c0-0000-7000-8000-0000000000bb';
    expect((await enrollWith(other, ['10.210.0.0/16'])).wireguardIp).toBe('10.210.0.1');
    // An agent before the field reports none.
    const third = '0192f0c0-0000-7000-8000-0000000000cc';
    expect((await enrollWith(third)).wireguardIp).toBe('10.210.2.1');
    expect(wireguard.perOrganization.size).toBe(0);
    expect(
      published
        .filter((event) => event.type === 'fleet.wireguard_range.assigned')
        .map((event) => event.payload['network']),
    ).toEqual(['10.210.1.0/24', '10.210.0.0/24', '10.210.2.0/24']);
  });

  // ADR 0037: with `per-organization` ranges, organizations do not wait for each other, and the
  // pool's 256 ranges bound no number of them.
  it('repeats ranges across organizations with per-organization ranges', async () => {
    const { issue, enroll, wireguard } = setup(null, 'per-organization');
    const organizations = Array.from(
      { length: 300 },
      (_, i) => `0192f0c0-0000-7000-8000-${i.toString(16).padStart(12, '0')}`,
    );
    for (const [index, organizationId] of organizations.entries()) {
      const token = await issue.execute({ organizationId, actor });
      const result = await enroll.execute({
        joinToken: token.value,
        csrPem: FAKE_CSR,
        facts: { hostname: 'server' },
        agentVersion: '0.1.0',
        privatePrefixes: index === 7 ? ['10.210.0.0/24'] : [],
      });
      expect(result.wireguardIp).toBe(index === 7 ? '10.210.1.1' : '10.210.0.1');
    }
    expect(wireguard.ranges_.size).toBe(300);
    expect(wireguard.perOrganization.size).toBe(300);
    // Each organization's range under its own lock; never the installation's.
    expect(wireguard.locks.filter((lock) => lock === 'ranges')).toEqual([]);
    expect(wireguard.locks.slice(0, 2)).toEqual([
      `range:${organizations[0] ?? ''}`,
      `addresses:${organizations[0] ?? ''}`,
    ]);
  });

  it('refuses a WireGuard public key that is not 32 bytes in base64, before any database work', async () => {
    const { issue, enroll, transaction } = setup();
    const token = await issue.execute({ organizationId: org, actor });
    const opened = transaction.opened;
    for (const wireguardPublicKey of [
      Buffer.alloc(31, 1).toString('base64'),
      'not a key',
      `${Buffer.alloc(32, 1).toString('base64')}\n`,
      'x'.repeat(10_000),
    ])
      await expect(
        enroll.execute({
          joinToken: token.value,
          csrPem: FAKE_CSR,
          facts: { hostname: 'badkey' },
          agentVersion: '0.1.0',
          wireguardPublicKey,
        }),
      ).rejects.toMatchObject({ code: 'wireguard_public_key_invalid' });
    expect(transaction.opened).toBe(opened);
  });

  it('finds the token by hash alone, then writes only inside its organization', async () => {
    const { issue, enroll, tokens, nodes, transaction } = setup();
    const token = await issue.execute({ organizationId: org, actor });
    const hash = tokens.records.get(token.id)?.tokenHash ?? '';
    let insertedIn = '';
    const insert = nodes.insert.bind(nodes);
    nodes.insert = (node) => {
      insertedIn = transaction.current;
      return insert(node);
    };
    await enroll.execute({
      joinToken: token.value,
      csrPem: FAKE_CSR,
      facts: { hostname: 'scoped' },
      agentVersion: '0.1.0',
    });
    expect(transaction.scopes).toEqual([`tenant:${org}`, `enrollment:${hash}`, `tenant:${org}`]);
    expect(insertedIn).toBe(`tenant:${org}`);
  });

  it('reports a rejected CSR as is, before any tenant write, and keeps the token', async () => {
    const { issue, enroll, tokens, nodes, transaction } = setup();
    const token = await issue.execute({ organizationId: org, actor });
    await expect(
      enroll.execute({
        joinToken: token.value,
        csrPem: 'not a certificate request',
        facts: {},
        agentVersion: '0.1.0',
      }),
    ).rejects.toThrow('bad csr');
    expect(transaction.scopes.filter((scope) => scope.startsWith('tenant:'))).toHaveLength(1);
    expect(nodes.nodes).toHaveLength(0);
    expect(tokens.records.get(token.id)?.usedAt).toBeNull();
  });

  it('enrolls a node with a fresh token and consumes it', async () => {
    const { issue, enroll, nodes, tokens, ca, published } = setup();
    const token = await issue.execute({ organizationId: org, actor });

    const result = await enroll.execute({
      joinToken: token.value,
      csrPem: FAKE_CSR,
      facts: { hostname: 'Edge-1.example.com', cpu_count: 4, bogus: { nested: true } },
      agentVersion: '0.1.0',
      ip: '198.51.100.7',
    });

    expect(result.organizationId).toBe(org);
    expect(result.leaseEpoch).toBe(1);
    expect(result.certificatePem).toContain('NODE1');
    expect(result.caPem).toContain('FAKECA');
    expect(result.confirmationPublicKeyPem).toContain('PUBLIC KEY');
    expect(nodes.nodes).toHaveLength(1);
    expect(nodes.nodes[0]).toMatchObject({
      id: result.nodeId,
      organizationId: org,
      name: 'edge-1',
      status: 'enrolling',
      facts: { hostname: 'Edge-1.example.com', cpu_count: 4, agent_version: '0.1.0' },
    });
    expect(nodes.certificates[0]).toMatchObject({
      nodeId: result.nodeId,
      serial: '0001',
      revokedAt: null,
    });
    expect(ca.issued[0]).toEqual({ csrPem: FAKE_CSR, organizationId: org, nodeId: result.nodeId });
    expect(tokens.records.get(token.id)).toMatchObject({ usedByNodeId: result.nodeId });
    expect(tokens.records.get(token.id)?.usedAt).not.toBeNull();
    // The organization's first node also gives it its WireGuard range (ADR 0033).
    expect(published.map((e) => e.type)).toEqual([
      'fleet.join_token.issued',
      'fleet.wireguard_range.assigned',
      'fleet.node.enrolled',
    ]);
    expect(published[2]?.actor).toEqual({ kind: 'node', id: result.nodeId, ip: '198.51.100.7' });
  });

  it('rejects a reused token with the same message as an unknown one', async () => {
    const { issue, enroll } = setup();
    const token = await issue.execute({ organizationId: org, actor });
    await enroll.execute({
      joinToken: token.value,
      csrPem: FAKE_CSR,
      facts: { hostname: 'a-1' },
      agentVersion: '0.1.0',
    });

    const reuse = enroll.execute({
      joinToken: token.value,
      csrPem: FAKE_CSR,
      facts: { hostname: 'a-2' },
      agentVersion: '0.1.0',
    });
    await expect(reuse).rejects.toThrow(JoinTokenRejectedError);
    await expect(reuse).rejects.toThrow('join token is invalid, expired or already used');
    const unknown = enroll.execute({
      joinToken: new Secret('x'.repeat(43)),
      csrPem: FAKE_CSR,
      facts: {},
      agentVersion: '0.1.0',
    });
    await expect(unknown).rejects.toThrow('join token is invalid, expired or already used');
  });

  it('rejects expired and malformed tokens', async () => {
    const { issue, enroll } = setup();
    const issuedAt = new Date('2026-11-03T12:00:00Z');
    const token = await issue.execute({ organizationId: org, actor }, issuedAt);
    const late = new Date(issuedAt.getTime() + 15 * 60_000 + 1);
    await expect(
      enroll.execute(
        { joinToken: token.value, csrPem: FAKE_CSR, facts: {}, agentVersion: '0.1.0' },
        late,
      ),
    ).rejects.toMatchObject({ reason: 'expired' });
    await expect(
      enroll.execute({
        joinToken: new Secret('not a token'),
        csrPem: FAKE_CSR,
        facts: {},
        agentVersion: '0.1.0',
      }),
    ).rejects.toMatchObject({ reason: 'malformed' });
  });

  it('refuses a malformed request before it opens a transaction (#346)', async () => {
    const { issue, enroll, transaction } = setup();
    const token = await issue.execute({ organizationId: org, actor });
    const before = { opened: transaction.opened, scopes: transaction.scopes.length };
    for (const command of [
      { joinToken: new Secret('not a token'), csrPem: FAKE_CSR },
      { joinToken: new Secret(`${token.value.expose()}'; DROP TABLE nodes;--`), csrPem: FAKE_CSR },
      { joinToken: new Secret('x'.repeat(100_000)), csrPem: FAKE_CSR },
      { joinToken: token.value, csrPem: 'x'.repeat(8 * 1024 + 1) },
    ]) {
      expect(() => {
        enroll.validate(command);
      }).toThrow();
      await expect(
        enroll.execute({ ...command, facts: {}, agentVersion: '0.1.0' }),
      ).rejects.toBeDefined();
    }
    expect({ opened: transaction.opened, scopes: transaction.scopes.length }).toEqual(before);
  });

  it('rejects duplicate node names and oversized CSRs without touching the token', async () => {
    const { issue, enroll, tokens } = setup();
    const first = await issue.execute({ organizationId: org, actor });
    await enroll.execute({
      joinToken: first.value,
      csrPem: FAKE_CSR,
      facts: {},
      agentVersion: '0.1.0',
      name: 'edge-1',
    });

    const second = await issue.execute({ organizationId: org, actor });
    await expect(
      enroll.execute({
        joinToken: second.value,
        csrPem: FAKE_CSR,
        facts: {},
        agentVersion: '0.1.0',
        name: 'edge-1',
      }),
    ).rejects.toThrow(ConflictError);
    await expect(
      enroll.execute({
        joinToken: second.value,
        csrPem: 'x'.repeat(10_000),
        facts: {},
        agentVersion: '0.1.0',
      }),
    ).rejects.toMatchObject({ kind: 'invalid', code: 'csr_too_large' });
    expect(tokens.records.get(second.id)?.usedAt).toBeNull();
  });

  it('gives a server that was accepted its name and its address, whatever it says (ADR 0043)', async () => {
    const { issue, enroll, nodes, accepted, published } = setup();
    const token = await issue.execute({ organizationId: org, actor, pairingId: 'pairing-1' });
    accepted.set(token.id, {
      pairingId: 'pairing-1',
      name: 'web-10',
      publicAddress: '8.8.4.4',
    } as PairingCandidate);
    await enroll.execute({
      joinToken: token.value,
      csrPem: FAKE_CSR,
      facts: { hostname: 'ubuntu-noble-latest' },
      name: 'another-name',
      agentVersion: '0.1.0',
    });
    expect(nodes.nodes).toMatchObject([{ name: 'web-10', publicAddresses: ['8.8.4.4'] }]);
    expect(published.map(({ type, payload }) => [type, payload])).toMatchObject([
      ['fleet.join_token.issued', { pairingId: 'pairing-1' }],
      ['fleet.wireguard_range.assigned', {}],
      ['fleet.node.enrolled', { pairingId: 'pairing-1', publicAddress: '8.8.4.4' }],
    ]);
  });

  it('falls back to a generated name when the hostname is unusable', async () => {
    const { issue, enroll } = setup();
    const token = await issue.execute({ organizationId: org, actor });
    const result = await enroll.execute({
      joinToken: token.value,
      csrPem: FAKE_CSR,
      facts: { hostname: '___' },
      agentVersion: '0.1.0',
    });
    expect(result.nodeId).toBeDefined();
  });
});
