import type { ResourceContext, TenantMembership, TenantResource } from '@shipkeep/domain';

export const TENANT_ACCESS_STORE = Symbol('TenantAccessStore');
export interface TenantAccessRecord {
  readonly membership: TenantMembership;
  readonly resource: TenantResource;
  /** The organization is being deleted (ADR 0037, section 8). */
  readonly deleting?: boolean;
}
/** An environment with where it is, as its name and its address say it. */
export interface PlacedEnvironment {
  readonly id: string;
  readonly name: string;
  readonly protected: boolean;
  readonly project: { readonly id: string; readonly name: string; readonly slug: string };
}
/** Scoped reads participate in the caller's transaction, including identity mutation locks. */
export interface TenantAccessStore {
  transaction<T>(organizationId: string, operation: () => Promise<T>): Promise<T>;
  resolve(
    userId: string,
    organizationId: string,
    target: ResourceContext,
  ): Promise<TenantAccessRecord | undefined>;
  /** Every role a person holds in an organization, and its environments, for a list of them all. */
  everywhere(
    userId: string,
    organizationId: string,
  ): Promise<
    | (Omit<TenantAccessRecord, 'resource'> & {
        readonly environments: readonly PlacedEnvironment[];
      })
    | undefined
  >;
}
