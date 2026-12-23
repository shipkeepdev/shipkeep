import { InvalidInputError } from '@shipkeep/domain';

/** A name has 253 characters at most: 63 for an application's label, one dot, and the domain. */
export const MAX_APPLICATION_DOMAIN_LENGTH = 189;
/** What an agent routes, without a wildcard label: the last label has letters only. */
const DOMAIN = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * The domain under which a server gives its applications an address (ADR 0039, section 3), in lower
 * case. Neither the control plane's name nor a parent of it: an application's label could then be
 * the control plane's own name.
 */
export function nodeApplicationDomain(input: string, controlPlaneHost: string): string {
  const domain = input.toLowerCase();
  // The value is never repeated: it may be large or carry anything.
  if (domain.length > MAX_APPLICATION_DOMAIN_LENGTH || !DOMAIN.test(domain))
    throw new InvalidInputError(
      'node_application_domain_invalid',
      'The domain must be a full name such as apps.example.com, without the wildcard.',
    );
  const host = controlPlaneHost.toLowerCase().replace(/\.$/, '');
  if (host === domain || host.endsWith(`.${domain}`))
    throw new InvalidInputError(
      'node_application_domain_reserved',
      "The control plane's own address is this domain or under it: applications need another one.",
    );
  return domain;
}
