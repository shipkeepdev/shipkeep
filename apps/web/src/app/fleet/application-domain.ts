import type { RequestProblem } from '../identity/identity-api';

import { type DomainRecordCheck } from './fleet-api';
import { type Text } from './server-view';

/** What the API takes: a full name, without the wildcard, and room for an application's label. */
const DOMAIN = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const MAX_DOMAIN = 189;

export interface DnsRecord {
  readonly type: 'A' | 'AAAA';
  readonly name: string;
  readonly value: string;
}

/** The domain typed, without the wildcard or the dot people copy with it; null when it is none. */
export function readApplicationDomain(text: string): string | null {
  const domain = text.trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
  return domain.length <= MAX_DOMAIN && DOMAIN.test(domain) ? domain : null;
}

/** What to create at the domain's DNS provider: one record for each public address. */
export function wildcardRecords(domain: string, addresses: readonly string[]): DnsRecord[] {
  return addresses.map((value) => ({
    type: value.includes(':') ? 'AAAA' : 'A',
    name: `*.${domain}`,
    value,
  }));
}

/** What a check found. Only `serving` needs no confirmation: a proxy can explain the others. */
export function recordFinding(check: DomainRecordCheck): Text {
  if (check.status === 'none')
    return {
      t: 'No record answers under this domain yet. A new one can take a few minutes to be seen.',
    };
  if (check.status === 'private')
    return { t: 'The record leads to a private address, which visitors cannot reach.' };
  if (check.status === 'unknown')
    return { t: 'The DNS lookup failed, so nothing says where this domain leads.' };
  const values = { addresses: check.addresses.join(', ') };
  switch (check.match) {
    case 'serving':
      return { t: 'The record leads to this server.' };
    case 'partial':
      return {
        t: 'The record leads to {addresses}: one of them is not this server.',
        values,
      };
    case 'elsewhere':
      return {
        t: 'The record leads to {addresses}, not to this server. A proxy in front of it can explain that.',
        values,
      };
    default:
      return {
        t: 'The record leads to {addresses}. This server has no public address to compare it with.',
        values,
      };
  }
}

const REFUSALS: Readonly<Record<string, string>> = {
  node_application_domain_invalid: 'Enter a full name such as apps.example.com.',
  node_application_domain_reserved:
    'The control plane answers at this domain or under it: applications need another one.',
  node_application_domain_taken: 'Another server of the organization has this domain already.',
  node_application_domain_changed:
    'The domain of this server changed meanwhile: reload the page to see it.',
};

export function applicationDomainRefusal(problem: RequestProblem | undefined): string | null {
  return (problem && REFUSALS[problem.code]) ?? null;
}
