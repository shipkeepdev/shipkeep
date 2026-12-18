import type { ConfirmableAction, ConfirmationRequest } from '../domain/confirmation-token';

export interface ConfirmationRecord {
  readonly id: string;
  readonly organizationId: string;
  readonly userId: string;
  readonly action: ConfirmableAction;
  readonly target: string;
  readonly issuedAt: Date;
  readonly expiresAt: Date;
  readonly usedAt: Date | null;
}

export const CONFIRMATION_STORE = Symbol('ConfirmationStore');
/**
 * Every method runs inside the caller's tenant transaction (`runTenant`), or, for an action on the
 * account itself, in the account's own scope (`runAccountDiscovery`): such a row belongs to no
 * organization.
 */
export interface ConfirmationStore {
  insert(record: ConfirmationRecord): Promise<void>;
  /** Marks the token used if it is unused, unexpired and bound to exactly this request and user. */
  consume(id: string, request: ConfirmationRequest, userId: string, now: Date): Promise<boolean>;
  /** Whether `consume` would succeed now, without marking anything. */
  usable(id: string, request: ConfirmationRequest, userId: string, now: Date): Promise<boolean>;
}

export const CONFIRMATION_TRANSACTION = Symbol('ConfirmationTransaction');
export interface ConfirmationTransaction {
  runTenant<T>(organizationId: string, work: () => Promise<T>): Promise<T>;
  /** The account's own scope: its confirmations of actions on itself. */
  runAccountDiscovery<T>(userId: string, work: () => Promise<T>): Promise<T>;
}

/** The current name of a confirmable resource, typed back by the user. */
export interface ConfirmationTarget {
  readonly name: string;
  /**
   * Where the resource lives, for an action whose permission is checked on an environment. An
   * organization-scoped action leaves it out.
   */
  readonly environment?: { readonly projectId: string; readonly environmentId: string };
}
/** Implemented by the module that owns the resource; runs in the requester's context. */
export interface ConfirmationTargetResolver {
  resolve(request: ConfirmationRequest): Promise<ConfirmationTarget | null>;
}
export type { ConfirmableAction };
