import type { AccountStatus, OrganizationSuspension, SuspensionReason } from '@shipkeep/domain';

import type { Journey } from '../domain/journey';

/** An account as the operator's commands read it, locked for the change. */
export interface OperatorAccount {
  readonly id: string;
  readonly email: string;
  readonly status: AccountStatus;
  /** Whether its address was confirmed: an unsuspended account goes back to active, or pending. */
  readonly verified: boolean;
}

/** An organization as the operator's commands read it, locked for the change. */
export interface OperatorOrganization {
  readonly id: string;
  readonly slug: string;
  readonly suspension: OrganizationSuspension;
  /** The ids of its owners' accounts. */
  readonly owners: readonly string[];
}

export const OPERATOR_STORE = Symbol('OperatorStore');
/**
 * What the operator's commands read and change (ADR 0037, sections 5 and 7). Reads across
 * organizations run in the operator's scope, SELECT only; each organization's change runs in its
 * own tenant scope, all in one transaction with the audit of what they publish.
 */
export interface OperatorStore {
  transaction<T>(work: () => Promise<T>): Promise<T>;
  /** The account with this normalized address, locked until the transaction ends. */
  lockAccount(email: string): Promise<OperatorAccount | undefined>;
  setAccountStatus(
    accountId: string,
    change: { status: AccountStatus; reason: SuspensionReason | null; at: Date | null },
  ): Promise<void>;
  /** The organizations this account is the only owner of, read across organizations. */
  organizationsOwnedAlone(accountId: string): Promise<string[]>;
  /** The organizations suspended with this account, read across organizations. */
  organizationsSuspendedWith(accountId: string): Promise<string[]>;
  /** Runs `work` in the organization's own tenant scope, within the current transaction. */
  inOrganization<T>(organizationId: string, work: () => Promise<T>): Promise<T>;
  /** In its scope: the organization, locked until the transaction ends. */
  lockOrganization(organizationId: string): Promise<OperatorOrganization | undefined>;
  /** In its scope: its own suspension, a reason and its time, or neither. */
  setOwnSuspension(
    organizationId: string,
    reason: SuspensionReason | null,
    at: Date | null,
  ): Promise<void>;
  /** In its scope: the account it is suspended with, or none. */
  setSuspendedWith(organizationId: string, accountId: string | null): Promise<void>;
  /** In its scope: the addresses of the organization's owners, for the notices. */
  ownerEmails(organizationId: string): Promise<string[]>;
}

/** An event of no organization, as `audit system` prints it. */
export interface SystemEvent {
  readonly id: string;
  readonly createdAt: Date;
  readonly actorKind: string;
  readonly actorId: string | null;
  readonly ip: string | null;
  readonly action: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export const OPERATOR_REPORT_STORE = Symbol('OperatorReportStore');
/** What the operator's reports read: nothing is changed, and nothing is audited. */
export interface OperatorReportStore {
  /** Every organization, read across organizations, in id order. */
  organizations(): Promise<
    {
      readonly id: string;
      readonly slug: string;
      readonly createdAt: Date;
      readonly suspension: OrganizationSuspension;
    }[]
  >;
  /**
   * In the organization's own scope: its servers, and its deployments started from `since` to
   * `until`, both included, so that every organization of one report has the same window.
   */
  usage(
    organizationId: string,
    since: Date,
    until: Date,
  ): Promise<{ servers: number; deployments: number }>;
  /** In the organization's own scope: the steps its audit log holds, and its failures on the way. */
  journey(organizationId: string): Promise<Pick<Journey, 'reached' | 'failedDeployments'>>;
  /**
   * Events of no organization from `since`, oldest first by time then id, after the `after`
   * cursor: the time and id of the last event read.
   */
  systemEvents(
    since: Date | undefined,
    after: { readonly createdAt: Date; readonly id: string } | undefined,
    limit: number,
  ): Promise<SystemEvent[]>;
}
