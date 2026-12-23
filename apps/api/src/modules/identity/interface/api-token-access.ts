import { applyDecorators, SetMetadata } from '@nestjs/common';
import { ApiBearerAuth } from '@nestjs/swagger';
import type { Permission } from '@shipkeep/domain';

export const API_TOKEN_ACCESS = 'shipkeep:identity:api-token-access';

/** The one way to accept a token, so the contract says it of the routes that do, and of no other. */
function accept(access: TokenAccess): MethodDecorator {
  return applyDecorators(SetMetadata(API_TOKEN_ACCESS, access), ApiBearerAuth('apiToken'));
}

/** Explicit bearer opt-in; must match the route's declared account/tenant permission. */
export function AllowApiToken(permission: Permission): MethodDecorator {
  return accept(permission);
}

/** Instead of a permission: any live token, for an account route that answers about the token itself. */
export const ANY_TOKEN = 'any token';
export type TokenAccess = Permission | typeof ANY_TOKEN;
/** Only for what a token may know of itself: it reads nothing of the account or of a tenant. */
export function AllowAnyApiToken(): MethodDecorator {
  return accept(ANY_TOKEN);
}
