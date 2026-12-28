import type { OrganizationRole } from './access-api';

/** What an account may be in an organization (SPEC 7), from the least to the most. */
export const ORGANIZATION_ROLES: readonly OrganizationRole[] = ['member', 'admin', 'owner'];

export function roleLabel(role: OrganizationRole): string {
  return { owner: 'Owner', admin: 'Admin', member: 'Member' }[role];
}
