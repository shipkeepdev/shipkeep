/**
 * Why the operator of the installation suspended an account or an organization (ADR 0037): a
 * closed list of codes, shown as they are. Each sentence is a fixed source text, so that its
 * translation is looked up whole and nothing the server wrote is ever shown.
 */
export const SUSPENSION_REASONS = ['abuse', 'terms', 'legal', 'request', 'security'] as const;
export type SuspensionReason = (typeof SUSPENSION_REASONS)[number];

export function isSuspensionReason(value: unknown): value is SuspensionReason {
  return typeof value === 'string' && (SUSPENSION_REASONS as readonly string[]).includes(value);
}

const ACCOUNT: Readonly<Record<SuspensionReason, string>> = {
  abuse: 'This account is suspended by the operator of this installation. Reason: abuse.',
  terms: 'This account is suspended by the operator of this installation. Reason: terms.',
  legal: 'This account is suspended by the operator of this installation. Reason: legal.',
  request: 'This account is suspended by the operator of this installation. Reason: request.',
  security: 'This account is suspended by the operator of this installation. Reason: security.',
};

const ORGANIZATION: Readonly<Record<SuspensionReason, string>> = {
  abuse:
    'This organization is suspended by the operator of this installation. Reason: abuse. Its applications keep running; it can be read, exported and deleted, and nothing else.',
  terms:
    'This organization is suspended by the operator of this installation. Reason: terms. Its applications keep running; it can be read, exported and deleted, and nothing else.',
  legal:
    'This organization is suspended by the operator of this installation. Reason: legal. Its applications keep running; it can be read, exported and deleted, and nothing else.',
  request:
    'This organization is suspended by the operator of this installation. Reason: request. Its applications keep running; it can be read, exported and deleted, and nothing else.',
  security:
    'This organization is suspended by the operator of this installation. Reason: security. Its applications keep running; it can be read, exported and deleted, and nothing else.',
};

/** What sign-in says of a suspended account, after the right password. */
export function accountSuspendedText(reason: SuspensionReason | undefined): string {
  return reason
    ? ACCOUNT[reason]
    : 'This account is suspended by the operator of this installation.';
}

/** What the organization's page, and each change it refuses, say of its suspension. */
export function organizationSuspendedText(reason: SuspensionReason | undefined): string {
  return reason
    ? ORGANIZATION[reason]
    : 'This organization is suspended by the operator of this installation. Its applications keep running; it can be read, exported and deleted, and nothing else.';
}
