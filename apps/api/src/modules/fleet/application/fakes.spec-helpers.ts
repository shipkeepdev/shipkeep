// In-memory implementations of the fleet ports for unit tests.
import { runsControlPlane } from '../domain/control-plane-upgrade';
import type { JoinTokenRecord } from '../domain/join-token';
import type { NodeCertificateRecord, NodeFacts, NodeRecord, NodeStatus } from '../domain/node';

import type {
  CertificateAuthority,
  ConfirmationKeyProvider,
  FleetTransaction,
  IssuedCertificate,
  JoinTokenStore,
  MeshStore,
  NodeStore,
  WireGuardStore,
} from './ports';

/** Runs work inline and records every database context it was asked to open, in order. */
export class RecordingTransaction implements FleetTransaction {
  readonly scopes: string[] = [];
  /** The innermost context, or `none` outside any scoped call. */
  current = 'none';
  /** Transactions opened with `run`. */
  opened = 0;
  run<T>(work: () => Promise<T>): Promise<T> {
    this.opened++;
    return work();
  }
  runTenant<T>(organizationId: string, work: () => Promise<T>): Promise<T> {
    return this.scoped(`tenant:${organizationId}`, work);
  }
  runEnrollment<T>(tokenHash: string, work: () => Promise<T>): Promise<T> {
    return this.scoped(`enrollment:${tokenHash}`, work);
  }
  private async scoped<T>(scope: string, work: () => Promise<T>): Promise<T> {
    this.scopes.push(scope);
    const previous = this.current;
    this.current = scope;
    try {
      return await work();
    } finally {
      this.current = previous;
    }
  }
}

export class MemoryJoinTokenStore implements JoinTokenStore {
  readonly records = new Map<string, JoinTokenRecord>();
  insert(record: JoinTokenRecord): Promise<void> {
    this.records.set(record.id, record);
    return Promise.resolve();
  }
  findByHash(tokenHash: string): Promise<JoinTokenRecord | undefined> {
    return Promise.resolve([...this.records.values()].find((r) => r.tokenHash === tokenHash));
  }
  consume(id: string, nodeId: string, usedAt: Date): Promise<boolean> {
    const record = this.records.get(id);
    if (!record || record.usedAt !== null) return Promise.resolve(false);
    this.records.set(id, { ...record, usedAt, usedByNodeId: nodeId });
    return Promise.resolve(true);
  }
  revoke(_organizationId: string, id: string): Promise<boolean> {
    return Promise.resolve(this.records.get(id)?.usedAt === null && this.records.delete(id));
  }
}

/** The WireGuard ranges in memory, and the addresses of a MemoryNodeStore's nodes (ADR 0033). */
export class MemoryWireGuardStore implements WireGuardStore {
  readonly ranges_ = new Map<string, string>();
  /** The organizations whose range was given `perOrganization` (ADR 0037). */
  readonly perOrganization = new Set<string>();
  readonly locks: string[] = [];
  constructor(private readonly nodes: MemoryNodeStore) {}
  lockRanges(): Promise<void> {
    this.locks.push('ranges');
    return Promise.resolve();
  }
  lockRangeOf(organizationId: string): Promise<void> {
    this.locks.push(`range:${organizationId}`);
    return Promise.resolve();
  }
  ranges(): Promise<string[]> {
    return Promise.resolve([...this.ranges_.values()]);
  }
  rangeOf(organizationId: string): Promise<string | undefined> {
    return Promise.resolve(this.ranges_.get(organizationId));
  }
  insertRange(organizationId: string, network: string, perOrganization: boolean): Promise<void> {
    this.ranges_.set(organizationId, network);
    if (perOrganization) this.perOrganization.add(organizationId);
    return Promise.resolve();
  }
  lockAddresses(organizationId: string): Promise<void> {
    this.locks.push(`addresses:${organizationId}`);
    return Promise.resolve();
  }
  addresses(organizationId: string): Promise<string[]> {
    return Promise.resolve(
      this.nodes.nodes.flatMap((node) =>
        node.organizationId === organizationId && node.wireguardIp ? [node.wireguardIp] : [],
      ),
    );
  }
}

export class MemoryNodeStore implements NodeStore {
  readonly nodes: NodeRecord[] = [];
  readonly certificates: NodeCertificateRecord[] = [];
  insert(node: NodeRecord): Promise<void> {
    this.nodes.push(node);
    return Promise.resolve();
  }
  findByName(organizationId: string, name: string): Promise<NodeRecord | undefined> {
    return Promise.resolve(
      this.nodes.find(
        (n) => n.organizationId === organizationId && n.name === name && n.status !== 'removed',
      ),
    );
  }
  findByAddress(organizationId: string, address: string): Promise<NodeRecord | undefined> {
    return Promise.resolve(
      this.nodes.find(
        (node) =>
          node.organizationId === organizationId &&
          node.status !== 'removed' &&
          node.publicAddresses.includes(address),
      ),
    );
  }
  findById(organizationId: string, id: string): Promise<NodeRecord | undefined> {
    return Promise.resolve(
      this.nodes.find((node) => node.organizationId === organizationId && node.id === id),
    );
  }
  findControlPlane(organizationId: string): Promise<NodeRecord | undefined> {
    return Promise.resolve(
      this.nodes
        .filter(
          (node) =>
            node.organizationId === organizationId &&
            node.status !== 'removed' &&
            runsControlPlane(node.facts),
        )
        .sort((a, b) => b.id.localeCompare(a.id))
        .at(0),
    );
  }
  remove(organizationId: string, id: string): Promise<boolean> {
    const index = this.nodes.findIndex(
      (node) =>
        node.organizationId === organizationId && node.id === id && node.status !== 'removed',
    );
    const node = this.nodes.at(index);
    if (index < 0 || !node) return Promise.resolve(false);
    this.nodes[index] = { ...node, status: 'removed' };
    return Promise.resolve(true);
  }
  volumes(): Promise<never[]> {
    return Promise.resolve([]);
  }
  setPrivateNetworkReport(
    organizationId: string,
    id: string,
    version: bigint,
    unready: string | null,
  ): Promise<{ readonly version: bigint; readonly unready: string | null } | undefined> {
    const index = this.nodes.findIndex(
      (node) =>
        node.organizationId === organizationId && node.id === id && node.status !== 'removed',
    );
    const node = index < 0 ? undefined : this.nodes[index];
    if (!node) return Promise.resolve(undefined);
    const before = {
      version: node.privateNetworkVersion ?? 0n,
      unready: node.privateNetworkUnready ?? null,
    };
    if (before.version === version && before.unready === unready) return Promise.resolve(undefined);
    this.nodes[index] = { ...node, privateNetworkVersion: version, privateNetworkUnready: unready };
    return Promise.resolve(before);
  }

  setPeerListVersion(
    organizationId: string,
    id: string,
    version: bigint,
  ): Promise<{ readonly from: bigint } | undefined> {
    const index = this.nodes.findIndex(
      (node) =>
        node.organizationId === organizationId && node.id === id && node.status !== 'removed',
    );
    const node = index < 0 ? undefined : this.nodes[index];
    const from = node?.peerListVersion ?? 0n;
    if (!node || from === version) return Promise.resolve(undefined);
    this.nodes[index] = { ...node, peerListVersion: version };
    return Promise.resolve({ from });
  }
  markDropped(organizationId: string, version: bigint): Promise<void> {
    this.nodes.forEach((node, index) => {
      if (
        node.organizationId === organizationId &&
        node.status === 'removed' &&
        node.wireguardIp &&
        !node.droppedVersion
      )
        this.nodes[index] = { ...node, droppedVersion: version };
    });
    return Promise.resolve();
  }
  setSeenEndpoint(organizationId: string, id: string, endpoint: string): Promise<boolean> {
    const index = this.nodes.findIndex(
      (node) =>
        node.organizationId === organizationId &&
        node.id === id &&
        node.status !== 'removed' &&
        node.seenEndpoint !== endpoint,
    );
    const node = this.nodes.at(index);
    if (index < 0 || !node) return Promise.resolve(false);
    this.nodes[index] = { ...node, seenEndpoint: endpoint };
    return Promise.resolve(true);
  }
  releaseWireGuard(organizationId: string, id: string, address: string): Promise<boolean> {
    const index = this.nodes.findIndex(
      (node) =>
        node.organizationId === organizationId &&
        node.id === id &&
        node.status === 'removed' &&
        node.wireguardIp === address,
    );
    const node = index < 0 ? undefined : this.nodes[index];
    if (!node) return Promise.resolve(false);
    this.nodes[index] = { ...node, wireguardIp: null, droppedVersion: null };
    return Promise.resolve(true);
  }
  setWireGuard(
    organizationId: string,
    id: string,
    expected: string | null,
    publicKey: string,
    address: string,
  ): Promise<boolean> {
    const index = this.nodes.findIndex(
      (node) =>
        node.organizationId === organizationId &&
        node.id === id &&
        node.status !== 'removed' &&
        (node.wireguardPublicKey ?? null) === expected,
    );
    const node = this.nodes.at(index);
    if (index < 0 || !node) return Promise.resolve(false);
    this.nodes[index] = { ...node, wireguardPublicKey: publicKey, wireguardIp: address };
    return Promise.resolve(true);
  }
  /** Admissions locked, in order: `organizationId/id`. */
  readonly locked: string[] = [];
  lockForAdmission(organizationId: string, id: string): Promise<boolean> {
    this.locked.push(`${organizationId}/${id}`);
    return Promise.resolve(
      this.nodes.some((node) => node.organizationId === organizationId && node.id === id),
    );
  }
  list(organizationId: string, beforeId?: string): Promise<NodeRecord[]> {
    return Promise.resolve(this.page(organizationId, beforeId));
  }
  listPresent(organizationId: string, beforeId?: string): Promise<NodeRecord[]> {
    return Promise.resolve(
      this.page(organizationId, beforeId, (node) => node.status !== 'removed'),
    );
  }
  private page(
    organizationId: string,
    beforeId?: string,
    keep: (node: NodeRecord) => boolean = () => true,
  ): NodeRecord[] {
    return this.nodes
      .filter(
        (node) =>
          node.organizationId === organizationId && (!beforeId || node.id < beforeId) && keep(node),
      )
      .sort((a, b) => b.id.localeCompare(a.id))
      .slice(0, 100);
  }
  heartbeat(
    organizationId: string,
    id: string,
    expected: NodeStatus,
    next: NodeStatus,
    now: Date,
  ): Promise<boolean> {
    const index = this.nodes.findIndex(
      (node) =>
        node.organizationId === organizationId && node.id === id && node.status === expected,
    );
    const node = this.nodes.at(index);
    if (index < 0 || !node) return Promise.resolve(false);
    this.nodes[index] = { ...node, status: next, lastHeartbeatAt: now };
    return Promise.resolve(true);
  }
  updateFacts(organizationId: string, id: string, facts: NodeFacts): Promise<void> {
    const index = this.nodes.findIndex(
      (node) =>
        node.organizationId === organizationId && node.id === id && node.status !== 'removed',
    );
    const node = this.nodes.at(index);
    if (index >= 0 && node) this.nodes[index] = { ...node, facts };
    return Promise.resolve();
  }
  async mergeFacts(organizationId: string, id: string, facts: NodeFacts): Promise<boolean> {
    const node = await this.findById(organizationId, id);
    if (!node || node.status === 'removed') return false;
    if (Object.entries(facts).every(([key, value]) => node.facts[key] === value)) return false;
    await this.updateFacts(organizationId, id, { ...node.facts, ...facts });
    return true;
  }
  rename(
    organizationId: string,
    id: string,
    expected: string,
    name: string,
  ): Promise<NodeRecord | undefined> {
    const index = this.nodes.findIndex(
      (node) =>
        node.organizationId === organizationId &&
        node.id === id &&
        node.status !== 'removed' &&
        node.name === expected,
    );
    const node = this.nodes.at(index);
    if (index < 0 || !node) return Promise.resolve(undefined);
    const updated = { ...node, name };
    this.nodes[index] = updated;
    return Promise.resolve(updated);
  }
  setPublicAddresses(
    organizationId: string,
    id: string,
    expected: readonly string[],
    addresses: readonly string[],
  ): Promise<NodeRecord | undefined> {
    const index = this.nodes.findIndex(
      (node) =>
        node.organizationId === organizationId &&
        node.id === id &&
        node.status !== 'removed' &&
        node.publicAddresses.join() === expected.join(),
    );
    const node = this.nodes.at(index);
    if (index < 0 || !node) return Promise.resolve(undefined);
    const updated = { ...node, publicAddresses: [...addresses] };
    this.nodes[index] = updated;
    return Promise.resolve(updated);
  }
  setApplicationDomain(
    organizationId: string,
    id: string,
    expected: string | null,
    domain: string | null,
  ): Promise<NodeRecord | undefined> {
    const index = this.nodes.findIndex(
      (node) =>
        node.organizationId === organizationId &&
        node.id === id &&
        node.status !== 'removed' &&
        (node.applicationDomain ?? null) === expected,
    );
    const node = this.nodes.at(index);
    if (index < 0 || !node) return Promise.resolve(undefined);
    const updated = { ...node, applicationDomain: domain };
    this.nodes[index] = updated;
    return Promise.resolve(updated);
  }
  insertCertificate(certificate: NodeCertificateRecord): Promise<void> {
    this.certificates.push(certificate);
    return Promise.resolve();
  }
}

export class FakeCertificateAuthority implements CertificateAuthority {
  issued: { csrPem: string; organizationId: string; nodeId: string }[] = [];
  private serial = 0;
  caCertificatePem(): Promise<string> {
    return Promise.resolve('-----BEGIN CERTIFICATE-----\nFAKECA\n-----END CERTIFICATE-----\n');
  }
  caFingerprint(): Promise<string> {
    return Promise.resolve(`sha256:${'ab'.repeat(32)}`);
  }
  issueNodeCertificate(
    csrPem: string,
    identity: { organizationId: string; nodeId: string },
  ): Promise<IssuedCertificate> {
    if (!csrPem.includes('BEGIN CERTIFICATE REQUEST')) return Promise.reject(new Error('bad csr'));
    this.issued.push({ csrPem, ...identity });
    this.serial += 1;
    const notBefore = new Date('2026-11-03T12:00:00Z');
    return Promise.resolve({
      certificatePem: `-----BEGIN CERTIFICATE-----\nNODE${String(this.serial)}\n-----END CERTIFICATE-----\n`,
      serial: this.serial.toString(16).padStart(4, '0'),
      notBefore,
      notAfter: new Date(notBefore.getTime() + 30 * 864e5),
    });
  }
}

export class FakeConfirmationKeys implements ConfirmationKeyProvider {
  publicKeyPem(): Promise<string> {
    return Promise.resolve('-----BEGIN PUBLIC KEY-----\nFAKE\n-----END PUBLIC KEY-----\n');
  }
  signConfirmation(): Promise<Uint8Array> {
    return Promise.resolve(new Uint8Array(64));
  }
  verifyConfirmation(): Promise<boolean> {
    return Promise.resolve(false);
  }
}

export const FAKE_CSR =
  '-----BEGIN CERTIFICATE REQUEST-----\nMIIB\n-----END CERTIFICATE REQUEST-----\n';

/** Peer set versions by organization, as `wireguard_meshes` keeps them. */
export class MemoryMeshStore implements MeshStore {
  readonly versions = new Map<string, bigint>();
  /** What took the mesh lock, in order, with what the run read after it. */
  readonly calls: string[] = [];
  lock(organizationId: string): Promise<void> {
    this.calls.push(`lock ${organizationId}`);
    return Promise.resolve();
  }
  current(organizationId: string): Promise<bigint> {
    return Promise.resolve(this.versions.get(organizationId) ?? 0n);
  }
  next(organizationId: string, above: bigint, floor: bigint): Promise<bigint> {
    const current = this.versions.get(organizationId) ?? 0n;
    const next = (current > above ? current : above) + 1n;
    const version = next > floor ? next : floor;
    this.versions.set(organizationId, version);
    return Promise.resolve(version);
  }
}
