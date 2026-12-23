import { randomInt } from 'node:crypto';

import type { Route } from './pipeline';

/** The service whose names hold the address they resolve to (ADR 0039, section 3). */
const TEST_ADDRESSES = 'sslip.io';
const LABEL_CHARACTERS = 'abcdefghijklmnopqrstuvwxyz0123456789';
const SUFFIX_LENGTH = 6;

/** What a server offers for the address of its applications. */
export interface ServerAddresses {
  /** Its domain for applications: a wildcard record points at the server. */
  readonly applicationDomain?: string | null;
  /** Canonical addresses that an administrator declared. */
  readonly publicAddresses?: readonly string[];
}

/** The one name Shipkeep gives an application on a server, and how it is served there. */
export interface AutomaticAddress {
  readonly hostname: string;
  readonly tls: Route['tls'];
}

/**
 * The address that `auto_domain` gives an application on a server: under the server's domain in
 * HTTPS, or else, for an application without `domains`, a test address in plain HTTP. Null when
 * the server offers neither, or when it would be the control plane's own name.
 */
export function automaticAddress(
  label: string,
  domains: readonly string[],
  server: ServerAddresses,
  controlPlaneHost: string,
): AutomaticAddress | null {
  const address = addressOn(label, domains, server);
  return address?.hostname === plainName(controlPlaneHost) ? null : address;
}

/** Whether a server offers such an address, before the application has a label. */
export function offersAddress(domains: readonly string[], server: ServerAddresses): boolean {
  return addressOn('app', domains, server) !== null;
}

function addressOn(
  label: string,
  domains: readonly string[],
  { applicationDomain, publicAddresses = [] }: ServerAddresses,
): AutomaticAddress | null {
  if (applicationDomain) return { hostname: `${label}.${applicationDomain}`, tls: 'auto' };
  if (domains.length) return null;
  const address = publicAddresses.find((each) => !each.includes(':')) ?? publicAddresses.at(0);
  if (address === undefined) return null;
  const hostname = `${testLabel(label)}.${testAddress(address)}.${TEST_ADDRESSES}`;
  return { hostname, tls: 'off' };
}

/**
 * The address as sslip.io reads it. An IPv6 address is written with every digit: it would read
 * `1-2-3-4` in the middle of a shorter one as an IPv4 address, and answer with it.
 */
function testAddress(address: string): string {
  if (!address.includes(':')) return address.replaceAll('.', '-');
  const [head = '', tail] = address.split('::');
  const groups = (part: string | undefined) => (part ? part.split(':') : []);
  const [first, last] = [groups(head), groups(tail)];
  const zeros = Array.from({ length: 8 - first.length - last.length }, () => '0');
  return [...first, ...zeros, ...last].map((group) => group.padStart(4, '0')).join('-');
}

/** What sslip.io may read as an address in a label: dashed IPv4, dashed IPv6, or hexadecimal. */
const READS_AS_ADDRESS =
  /(?:^|-)(?:\d{1,3}-){3}\d{1,3}(?:-|$)|--|(?:^|-)(?:[0-9a-f]{1,4}-){7}[0-9a-f]{1,4}(?:-|$)|(?:^|-)[0-9a-f]{8,}(?:-|$)/;

/**
 * The label of a test address. sslip.io answers with the first address that it finds in a name, so
 * `web-10-0-0-1` would lead its visitors to 10.0.0.1: such a label becomes one word that is no
 * number.
 */
function testLabel(label: string): string {
  return READS_AS_ADDRESS.test(label) ? `${label.replaceAll('-', '')}app` : label;
}

/** The route of an application on a server: its domains, and the address given to it there. */
export function serverRoute(domains: readonly string[], automatic: AutomaticAddress | null): Route {
  // One mode for all the names of a route: a test address is alone, or not used.
  if (!automatic || (automatic.tls === 'off' && domains.length))
    return { hosts: domains, tls: 'auto' };
  return { hosts: [...new Set([...domains, automatic.hostname])], tls: automatic.tls };
}

/**
 * The label an application keeps in every automatic address: its name, with 6 random characters
 * when another application of the organization has it, or when it is the control plane's own.
 */
export function addressLabel(
  name: string,
  taken: boolean,
  controlPlaneHost: string,
  suffix: () => string = randomSuffix,
): string {
  const reserved = plainName(controlPlaneHost).split('.')[0] === name;
  return taken || reserved ? `${name}-${suffix()}` : name;
}

function randomSuffix(): string {
  return Array.from(
    { length: SUFFIX_LENGTH },
    () => LABEL_CHARACTERS[randomInt(LABEL_CHARACTERS.length)],
  ).join('');
}

/** DNS compares without case, and a name with one final dot is the same absolute name. */
function plainName(name: string): string {
  return name.toLowerCase().replace(/\.$/, '');
}
