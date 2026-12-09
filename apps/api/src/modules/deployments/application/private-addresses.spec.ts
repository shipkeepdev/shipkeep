import type { DomainEvent } from '@shipkeep/domain';
import { describe, expect, it } from 'vitest';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';

import type { PrivateAddressStore } from './ports';
import { PrivateAddresses } from './private-addresses';

const org = '0192f0c0-0000-7000-8000-0000000000aa';
const project = '0192f0c0-0000-7000-8000-0000000000bb';
const node = '0192f0c0-0000-7000-8000-000000000001';
const block = '10.216.8.0/21';
const env = (n: number) => `0192f0c0-0000-7000-8000-0000000001${String(n).padStart(2, '0')}`;
const allocation = (n: number) => `0192f0c0-0000-7000-8000-0000000002${String(n).padStart(2, '0')}`;

/** Rows as the tables hold them; `released` stands for a released version. */
class MemoryStore implements PrivateAddressStore {
  readonly calls: string[] = [];
  readonly subnets: {
    nodeId: string;
    index: number;
    environmentId: string | null;
    released: boolean;
  }[] = [];
  readonly addresses: {
    nodeId: string;
    index: number;
    host: number;
    allocationId: string | null;
    released?: boolean;
  }[] = [];

  lock(organizationId: string): Promise<void> {
    this.calls.push(`lock ${organizationId}`);
    return Promise.resolve();
  }
  heldSubnet(_o: string, environmentId: string, nodeId: string): Promise<number | undefined> {
    this.calls.push('read');
    return Promise.resolve(
      this.subnets.find(
        (row) => row.nodeId === nodeId && row.environmentId === environmentId && !row.released,
      )?.index,
    );
  }
  subnetIndexes(_o: string, nodeId: string): Promise<number[]> {
    return Promise.resolve(
      this.subnets.filter((row) => row.nodeId === nodeId).map((row) => row.index),
    );
  }
  insertSubnet(subnet: {
    nodeId: string;
    subnetIndex: number;
    environmentId: string;
  }): Promise<void> {
    this.subnets.push({
      nodeId: subnet.nodeId,
      index: subnet.subnetIndex,
      environmentId: subnet.environmentId,
      released: false,
    });
    return Promise.resolve();
  }
  addressOf(
    _o: string,
    allocationId: string,
  ): Promise<{ subnetIndex: number; host: number } | undefined> {
    this.calls.push('read');
    const row = this.addresses.find(
      (candidate) => candidate.allocationId === allocationId && !candidate.released,
    );
    return Promise.resolve(row ? { subnetIndex: row.index, host: row.host } : undefined);
  }
  hosts(_o: string, nodeId: string, subnetIndex: number): Promise<number[]> {
    return Promise.resolve(
      this.addresses
        .filter((row) => row.nodeId === nodeId && row.index === subnetIndex)
        .map((row) => row.host),
    );
  }
  insertAddress(address: {
    nodeId: string;
    subnetIndex: number;
    host: number;
    allocationId: string;
  }): Promise<void> {
    this.addresses.push({
      nodeId: address.nodeId,
      index: address.subnetIndex,
      host: address.host,
      allocationId: address.allocationId,
    });
    return Promise.resolve();
  }
}

function setup() {
  const store = new MemoryStore();
  const bus = new DomainEventBus();
  const published: DomainEvent[] = [];
  bus.subscribe((event) => {
    published.push(event);
    return Promise.resolve();
  });
  return { store, published, addresses: new PrivateAddresses(store, bus) };
}

const subnet = (addresses: PrivateAddresses, n: number) =>
  addresses.subnetFor({
    organizationId: org,
    projectId: project,
    environmentId: env(n),
    nodeId: node,
    block,
  });

describe('PrivateAddresses (ADR 0034)', () => {
  it('gives an environment the lowest free /27 of a server once, and keeps it', async () => {
    const { store, published, addresses } = setup();
    expect(await subnet(addresses, 1)).toEqual({ index: 0, subnet: '10.216.8.0/27' });
    expect(await subnet(addresses, 2)).toEqual({ index: 1, subnet: '10.216.8.32/27' });
    expect(await subnet(addresses, 1)).toEqual({ index: 0, subnet: '10.216.8.0/27' });
    expect(published.map((event) => [event.type, event.target.id, event.payload])).toEqual([
      [
        'environment_subnet.assigned',
        env(1),
        { projectId: project, nodeId: node, subnet: '10.216.8.0/27' },
      ],
      [
        'environment_subnet.assigned',
        env(2),
        { projectId: project, nodeId: node, subnet: '10.216.8.32/27' },
      ],
    ]);
    // The organization's lock comes before anything is read.
    expect(store.calls[0]).toBe(`lock ${org}`);
  });

  it('never gives again a /27 that a released row still holds', async () => {
    const { store, addresses } = setup();
    store.subnets.push({ nodeId: node, index: 0, environmentId: env(1), released: true });
    store.subnets.push({ nodeId: node, index: 1, environmentId: null, released: false });
    // The environment's released /27 is no longer its: it gets a new one, above both.
    expect((await subnet(addresses, 1)).index).toBe(2);
  });

  it('refuses a 65th environment on a server', async () => {
    const { store, addresses } = setup();
    for (let index = 0; index < 64; index++)
      store.subnets.push({ nodeId: node, index, environmentId: null, released: true });
    await expect(subnet(addresses, 1)).rejects.toMatchObject({ code: 'environment_subnets_full' });
  });

  it('gives a container the lowest free host of its /27 once, and keeps it', async () => {
    const { published, addresses } = setup();
    const given = await subnet(addresses, 1);
    const address = (n: number) =>
      addresses.addressFor({
        organizationId: org,
        allocationId: allocation(n),
        nodeId: node,
        subnet: given,
      });
    expect(await address(1)).toBe('10.216.8.2');
    expect(await address(2)).toBe('10.216.8.3');
    expect(await address(1)).toBe('10.216.8.2');
    expect(
      published
        .filter((event) => event.type === 'container_address.assigned')
        .map((event) => [event.target.id, event.payload]),
    ).toEqual([
      [allocation(1), { nodeId: node, address: '10.216.8.2' }],
      [allocation(2), { nodeId: node, address: '10.216.8.3' }],
    ]);
  });

  it('gives an allocation whose address was released a new one, never the one being dropped', async () => {
    const { store, addresses } = setup();
    const given = await subnet(addresses, 1);
    // The servers are dropping .2: until its row goes, it is no one's, and no one else's either.
    store.addresses.push({
      nodeId: node,
      index: 0,
      host: 2,
      allocationId: allocation(1),
      released: true,
    });
    expect(
      await addresses.addressFor({
        organizationId: org,
        allocationId: allocation(1),
        nodeId: node,
        subnet: given,
      }),
    ).toBe('10.216.8.3');
  });

  it('refuses a 30th container of one environment on a server, and an address outside its /27', async () => {
    const { store, addresses } = setup();
    const given = await subnet(addresses, 1);
    for (let host = 2; host <= 30; host++)
      store.addresses.push({ nodeId: node, index: 0, host, allocationId: null });
    await expect(
      addresses.addressFor({
        organizationId: org,
        allocationId: allocation(1),
        nodeId: node,
        subnet: given,
      }),
    ).rejects.toMatchObject({ code: 'container_addresses_full' });
    store.addresses.push({ nodeId: node, index: 5, host: 2, allocationId: allocation(9) });
    await expect(
      addresses.addressFor({
        organizationId: org,
        allocationId: allocation(9),
        nodeId: node,
        subnet: given,
      }),
    ).rejects.toThrow(/outside its environment's subnet/);
  });
});
