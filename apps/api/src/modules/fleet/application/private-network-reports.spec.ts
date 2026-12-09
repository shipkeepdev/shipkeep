import { create } from '@bufbuild/protobuf';
import type { DomainEvent } from '@shipkeep/domain';
import { StateReportSchema } from '@shipkeep/proto-ts';
import { describe, expect, it } from 'vitest';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import type { NodeRecord } from '../domain/node';
import { UNREADABLE_UNREADY } from '../domain/private-network';

import { MemoryNodeStore, RecordingTransaction } from './fakes.spec-helpers';
import { PrivateNetworkReports } from './private-network-reports';
import { StateReports } from './state-reports';

const org = '0192f0c0-0000-7000-8000-0000000000aa';
const nodeId = '0192f0c0-0000-7000-8000-000000000001';
const identity = { organizationId: org, nodeId, serial: '0a' };
const now = new Date('2026-12-09T12:00:00Z');
const version = BigInt(now.getTime());

function setup(change: Partial<NodeRecord> = {}) {
  const nodes = new MemoryNodeStore();
  nodes.nodes.push({
    id: nodeId,
    organizationId: org,
    name: 'server-1',
    status: 'ready',
    labels: {},
    facts: {},
    publicAddresses: [],
    leaseEpoch: 1,
    createdAt: now,
    lastHeartbeatAt: null,
    ...change,
  });
  const bus = new DomainEventBus();
  const published: DomainEvent[] = [];
  bus.subscribe((event) => {
    published.push(event);
    return Promise.resolve();
  });
  const transaction = new RecordingTransaction();
  const reports = new StateReports();
  const service = new PrivateNetworkReports(nodes, transaction, bus, reports);
  const node = () => nodes.nodes.find((candidate) => candidate.id === nodeId);
  return { service, reports, published, transaction, node };
}

describe('PrivateNetworkReports (ADR 0034)', () => {
  it('records what a node says, and audits each change once', async () => {
    const { service, published, transaction, node } = setup();
    await service.record(identity, 0n, 'the private network set does not name it yet', now);
    await service.record(identity, 0n, 'the private network set does not name it yet', now);
    await service.record(identity, version, '', now);
    expect([node()?.privateNetworkVersion, node()?.privateNetworkUnready]).toEqual([version, '']);
    expect(published.map((event) => [event.type, event.payload])).toEqual([
      [
        'fleet.node.private_network_reported',
        {
          from: { version: '0', unready: null },
          to: { version: '0', unready: 'the private network set does not name it yet' },
        },
      ],
      [
        'fleet.node.private_network_reported',
        {
          from: { version: '0', unready: 'the private network set does not name it yet' },
          to: { version: String(version), unready: '' },
        },
      ],
    ]);
    expect(published.every((event) => event.actor.kind === 'node')).toBe(true);
    // In the organization's own transaction, as every tenant write.
    expect(transaction.scopes.every((scope) => scope === `tenant:${org}`)).toBe(true);
  });

  it('records a placeholder for a reason that is not readable text', async () => {
    const { service, node } = setup();
    await service.record(identity, 0n, '\u001b[2Jcleared', now);
    expect(node()?.privateNetworkUnready).toBe(UNREADABLE_UNREADY);
  });

  it('takes a version further ahead than the clock allows as none', async () => {
    const { service, node } = setup({ privateNetworkVersion: 5n, privateNetworkUnready: '' });
    await service.record(identity, 9_223_372_036_854_775_806n, '', now);
    expect(node()?.privateNetworkVersion).toBe(0n);
  });

  it('records nothing for a removed node', async () => {
    const { service, published, node } = setup({ status: 'removed' });
    await service.record(identity, version, '', now);
    expect([node()?.privateNetworkVersion, published]).toEqual([undefined, []]);
  });

  it('reads every state report', async () => {
    const { service, reports, node } = setup();
    service.onModuleInit();
    await reports.deliver(
      identity,
      create(StateReportSchema, {
        privateNetworkVersion: 3n,
        privateNetworkUnready: "the private network's firewall is not set",
      }),
    );
    expect([node()?.privateNetworkVersion, node()?.privateNetworkUnready]).toEqual([
      3n,
      "the private network's firewall is not set",
    ]);
  });
});
