import { InvalidInputError, isTenantId, type Permission } from '@shipkeep/domain';

/** Lifetime of a confirmation token (SPEC 3.6). */
export const CONFIRMATION_TTL_SECONDS = 300;
/** Tolerated clock difference when checking `iat`. */
const CLOCK_SKEW_SECONDS = 60;
const MAX_TOKEN_LENGTH = 2048;

/**
 * Closed catalog of destructive actions that need a confirmation token, with the permission the
 * requester must hold on the action's scope. New destructive actions are added here with their
 * resolver and endpoint, never accepted by name alone.
 */
export const CONFIRMABLE_ACTIONS = {
  'node.remove': { permission: 'node.manage', scope: 'organization' },
  // An untracked container of a server (#501): the target is `<node id>/<container name>`, the
  // name typed is the container's. Checked by the control plane only: the removal it asks for
  // keeps the container's volumes, which needs no token on the agent.
  'node.container.remove': { permission: 'node.manage', scope: 'organization' },
  // The control plane itself (ADR 0028, section 3): the target is the server it runs on, the name
  // typed that server's. Owners only; checked by the control plane only: the agent of that server
  // checks the release's signature instead.
  'control_plane.upgrade': { permission: 'control_plane.upgrade', scope: 'organization' },
  // The target is the application id; the permission is checked on its environment.
  'application.delete': { permission: 'environment.update', scope: 'environment' },
  // A volume's data (ADR 0038, section 8): the target is the volume's id, the name typed the
  // volume's. Once it is spent, the control plane signs the one the server checks, which names the
  // volume in Docker (AgentConfirmations).
  'volume.remove': { permission: 'volume.delete', scope: 'environment' },
  // A managed database with its data (ADR 0038, section 8): the target is its id, the name typed
  // its own. Once it is spent, the control plane signs `volume.remove` for its volume alone.
  'database.delete': { permission: 'database.delete', scope: 'environment' },
  // A backup in place of a managed database (ADR 0038, section 7): the target is the database's id,
  // the name typed its own. Checked by the control plane only: no agent overwrites anything.
  'database.restore': { permission: 'database.delete', scope: 'environment' },
  // A backup, and its archive when Shipkeep removes them (ADR 0038, section 8): the target is its id,
  // the name typed its database's. Checked by the control plane only.
  'backup.delete': { permission: 'database.delete', scope: 'environment' },
  // The same for a backup of a volume, whose name is typed.
  'volume_backup.delete': { permission: 'volume.delete', scope: 'environment' },
  // An application's volumes replaced by what backups hold (ADR 0038, section 7): the target is the
  // application's id, the name typed the application's. Checked by the control plane only.
  'volume.restore': { permission: 'volume.delete', scope: 'environment' },
  // A backup target (ADR 0038, section 6): its identity goes with it, and only the recovery key
  // reads what its bucket holds. Checked by the control plane only.
  'backup_target.delete': { permission: 'organization.update', scope: 'organization' },
  // A GitHub App of the organization, replaced by another (ADR 0031, #844): the target is the App's
  // identifier on GitHub, the name typed the App's. Owners only, as its creation; checked by the
  // control plane only.
  'github_app.replace': { permission: 'integration.manage', scope: 'organization' },
  // The same App, removed with its key and its installations (ADR 0042).
  'github_app.remove': { permission: 'integration.manage', scope: 'organization' },
  // A server at its provider, with its data (ADR 0044): the target is the order Shipkeep placed for
  // it, the name typed the server's. Owners only, as the order; checked by the control plane only.
  'provider_server.delete': { permission: 'billing.manage', scope: 'organization' },
  // The organization itself (ADR 0037, section 8): the target is its id, the name typed its slug.
  // Owners only; checked by the control plane only.
  'organization.delete': { permission: 'organization.delete', scope: 'organization' },
  // The requester's own account (ADR 0037, section 8): the target is its id, the name typed its
  // address. It belongs to no organization: its claims carry the account's id as `org`, and only
  // the control plane checks it.
  'account.delete': { permission: null, scope: 'account' },
} as const satisfies Record<
  string,
  | { permission: Permission; scope: 'organization' | 'environment' }
  | { permission: null; scope: 'account' }
>;
export type ConfirmableAction = keyof typeof CONFIRMABLE_ACTIONS;
/** The actions on the requester's own account, confirmed outside any organization. */
export type AccountAction = {
  [K in ConfirmableAction]: (typeof CONFIRMABLE_ACTIONS)[K]['scope'] extends 'account' ? K : never;
}[ConfirmableAction];
/** The actions on an organization's resources. */
export type TenantAction = Exclude<ConfirmableAction, AccountAction>;

export function isConfirmableAction(value: unknown): value is ConfirmableAction {
  return typeof value === 'string' && Object.hasOwn(CONFIRMABLE_ACTIONS, value);
}

export function isAccountAction(value: unknown): value is AccountAction {
  return isConfirmableAction(value) && CONFIRMABLE_ACTIONS[value].scope === 'account';
}

export function isTenantAction(value: unknown): value is TenantAction {
  return isConfirmableAction(value) && CONFIRMABLE_ACTIONS[value].scope !== 'account';
}

/** JWT claims of a confirmation token; times are whole seconds since the epoch. */
export interface ConfirmationClaims {
  readonly jti: string;
  readonly org: string;
  readonly action: ConfirmableAction;
  readonly target: string;
  readonly sub: string;
  readonly iat: number;
  readonly exp: number;
}

export interface ConfirmationRequest {
  readonly organizationId: string;
  readonly action: ConfirmableAction;
  readonly target: string;
}

export class ConfirmationRejectedError extends InvalidInputError {
  constructor() {
    // One message for every reason: a caller learns nothing about which check failed.
    super('confirmation_rejected', 'The confirmation is invalid, expired, used or does not match.');
  }
}

const HEADER = base64url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' }));
const TARGET = /^[A-Za-z0-9._:/-]{1,128}$/;

export function confirmationClaims(input: {
  id: string;
  request: ConfirmationRequest;
  userId: string;
  now: Date;
}): ConfirmationClaims {
  const iat = Math.floor(input.now.getTime() / 1000);
  const claims = {
    jti: input.id,
    org: input.request.organizationId,
    action: input.request.action,
    target: input.request.target,
    sub: input.userId,
    iat,
    exp: iat + CONFIRMATION_TTL_SECONDS,
  };
  if (!validClaims(claims)) throw new ConfirmationRejectedError();
  return claims;
}

/** `base64url(header).base64url(claims)`, the bytes the confirmation key signs. */
export function signingInput(claims: ConfirmationClaims): string {
  // Fixed key order: the token is reproducible and never carries unexpected members.
  const payload = {
    jti: claims.jti,
    org: claims.org,
    action: claims.action,
    target: claims.target,
    sub: claims.sub,
    iat: claims.iat,
    exp: claims.exp,
  };
  return `${HEADER}.${base64url(JSON.stringify(payload))}`;
}

export function compactToken(input: string, signature: Uint8Array): string {
  return `${input}.${Buffer.from(signature).toString('base64url')}`;
}

/** Strict parse: exact header, exact claim set, canonical encodings. Null when malformed. */
export function parseConfirmationToken(
  token: string,
): { claims: ConfirmationClaims; signingInput: string; signature: Uint8Array } | null {
  if (token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== HEADER) return null;
  const [, payload = '', signature = ''] = parts;
  const bytes = decode(signature);
  if (!bytes || bytes.length !== 64) return null;
  const json = decode(payload);
  if (!json) return null;
  let claims: unknown;
  try {
    claims = JSON.parse(json.toString('utf8'));
  } catch {
    return null;
  }
  if (!validClaims(claims)) return null;
  const input = `${HEADER}.${payload}`;
  // Reject equivalent but non-canonical payloads (key order, whitespace, extra members).
  if (signingInput(claims) !== input) return null;
  return { claims, signingInput: input, signature: bytes };
}

/** Claims match the request, the requester and the clock (expiry is exclusive). */
export function claimsMatch(
  claims: ConfirmationClaims,
  request: ConfirmationRequest,
  userId: string,
  now: Date,
): boolean {
  const seconds = Math.floor(now.getTime() / 1000);
  // Widened on purpose: the catalog grows, and a narrowed literal type must not skip the check.
  const action: string = claims.action;
  return (
    claims.org === request.organizationId &&
    action === request.action &&
    claims.target === request.target &&
    claims.sub === userId &&
    claims.iat <= seconds + CLOCK_SKEW_SECONDS &&
    seconds < claims.exp
  );
}

/** The typed confirmation must equal the resource's current name exactly. */
export function confirmationNameMatches(typed: string, actual: string): boolean {
  return typed.length > 0 && typed === actual;
}

function validClaims(value: unknown): value is ConfirmationClaims {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const claims = value as Record<string, unknown>;
  const keys = Object.keys(claims).sort().join(',');
  return (
    keys === 'action,exp,iat,jti,org,sub,target' &&
    isTenantId(claims['jti']) &&
    isTenantId(claims['org']) &&
    isTenantId(claims['sub']) &&
    isConfirmableAction(claims['action']) &&
    typeof claims['target'] === 'string' &&
    TARGET.test(claims['target']) &&
    Number.isSafeInteger(claims['iat']) &&
    Number.isSafeInteger(claims['exp']) &&
    (claims['exp'] as number) - (claims['iat'] as number) === CONFIRMATION_TTL_SECONDS
  );
}
function base64url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}
function decode(value: string): Buffer | null {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const bytes = Buffer.from(value, 'base64url');
  // Only the canonical encoding round-trips; this rejects padding bits and aliases.
  return bytes.toString('base64url') === value ? bytes : null;
}
