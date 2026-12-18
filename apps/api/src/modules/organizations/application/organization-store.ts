import type { OrganizationSettings, OrganizationSuspension } from '@shipkeep/domain';

export const ORGANIZATION_STORE = Symbol('OrganizationStore');
export interface OrganizationRecord extends OrganizationSettings {
  readonly id: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  /** Read where its members see it (ADR 0037, section 7); absent where nothing reads it. */
  readonly suspension?: OrganizationSuspension;
}
export interface OrganizationStore {
  transaction<T>(organizationId: string, operation: () => Promise<T>): Promise<T>;
  create(record: OrganizationRecord, ownerId: string): Promise<void>;
  /** The organization, when `ownerId` is one of its owners. Runs inside its `transaction`. */
  ownedBy(id: string, ownerId: string): Promise<OrganizationRecord | undefined>;
  update(id: string, settings: OrganizationSettings, now: Date): Promise<OrganizationRecord>;
}
