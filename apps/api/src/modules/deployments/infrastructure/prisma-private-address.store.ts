import { Injectable } from '@nestjs/common';

import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type { PrivateAddressStore } from '../application/ports';

/** Arbitrary key of the transaction lock that serializes an organization's private addresses. */
export const PRIVATE_ADDRESSES_LOCK = 7_315_333;

@Injectable()
export class PrismaPrivateAddressStore implements PrivateAddressStore {
  constructor(private readonly database: PrismaUnitOfWork) {}

  async lock(organizationId: string): Promise<void> {
    await this.database.client
      .$executeRaw`SELECT pg_advisory_xact_lock(${PRIVATE_ADDRESSES_LOCK}::int, hashtext(${organizationId}))`;
  }

  async heldSubnet(
    organizationId: string,
    environmentId: string,
    nodeId: string,
  ): Promise<number | undefined> {
    const row = await this.database.client.environmentSubnet.findFirst({
      where: { organizationId, environmentId, nodeId, releasedVersion: null },
      select: { subnetIndex: true },
    });
    return row?.subnetIndex;
  }

  async subnetIndexes(organizationId: string, nodeId: string): Promise<number[]> {
    const rows = await this.database.client.environmentSubnet.findMany({
      where: { organizationId, nodeId },
      select: { subnetIndex: true },
    });
    return rows.map((row) => row.subnetIndex);
  }

  async insertSubnet(subnet: {
    organizationId: string;
    nodeId: string;
    subnetIndex: number;
    projectId: string;
    environmentId: string;
  }): Promise<void> {
    await this.database.client.environmentSubnet.create({ data: subnet });
  }

  async addressOf(
    organizationId: string,
    allocationId: string,
  ): Promise<{ readonly subnetIndex: number; readonly host: number } | undefined> {
    const row = await this.database.client.containerAddress.findFirst({
      // A released address is being dropped by the servers: the allocation holds it no longer.
      where: { organizationId, allocationId, releasedVersion: null },
      select: { subnetIndex: true, host: true },
    });
    return row ?? undefined;
  }

  async hosts(organizationId: string, nodeId: string, subnetIndex: number): Promise<number[]> {
    const rows = await this.database.client.containerAddress.findMany({
      where: { organizationId, nodeId, subnetIndex },
      select: { host: true },
    });
    return rows.map((row) => row.host);
  }

  async insertAddress(address: {
    organizationId: string;
    nodeId: string;
    subnetIndex: number;
    host: number;
    allocationId: string;
  }): Promise<void> {
    await this.database.client.containerAddress.create({ data: address });
  }
}
