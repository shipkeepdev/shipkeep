import { type CustomDecorator, SetMetadata } from '@nestjs/common';
import type { Permission } from '@shipkeep/domain';

export const API_TOKEN_ACCESS = 'shipkeep:identity:api-token-access';
/** Explicit bearer opt-in; must match the route's declared account/tenant permission. */
export function AllowApiToken(permission: Permission): CustomDecorator {
  return SetMetadata(API_TOKEN_ACCESS, permission);
}

/** Instead of a permission: any live token, for an account route that answers about the token itself. */
export const ANY_TOKEN = 'any token';
export type TokenAccess = Permission | typeof ANY_TOKEN;
/** Only for what a token may know of itself: it reads nothing of the account or of a tenant. */
export function AllowAnyApiToken(): CustomDecorator {
  return SetMetadata(API_TOKEN_ACCESS, ANY_TOKEN);
}
