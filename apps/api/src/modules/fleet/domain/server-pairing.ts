import { randomBytes, randomInt } from 'node:crypto';
import { BlockList, isIP } from 'node:net';

import { InvalidInputError } from '@shipkeep/domain';

import { canonicalIpAddress } from './node-address';

/**
 * How long a pairing takes servers (ADR 0043). Its confirmation gives the server it accepts the
 * same time again, to install and enroll.
 */
export const PAIRING_TTL_MS = 60 * 60 * 1000;
/** Servers that can present themselves to one pairing. */
export const MAX_CANDIDATES = 3;
/** Wrong codes that end a pairing. */
export const MAX_WRONG_CODES = 5;

/** Consonants only, as RFC 8628 (section 6.1) advises: no word, and nothing read as a digit. */
export const CODE_LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';
const SIX_LETTERS = new RegExp(`^[${CODE_LETTERS}]{6}$`);
const REFERENCE = /^[A-Za-z0-9_-]{22}$/;
const LONGEST_TYPED_CODE = 32;

/** What the installer puts in place once the server is accepted, in its order. */
export const PAIRING_STEPS = ['docker', 'caddy', 'builds', 'agent'] as const;
export type PairingStep = (typeof PAIRING_STEPS)[number];

export type PairingState = 'open' | 'confirmed' | 'ended';
export type CandidateState = 'waiting' | 'confirmed' | 'refused';

/** An administrator's request to add a server: only the hash of its reference is kept. */
export interface ServerPairing {
  readonly id: string;
  readonly organizationId: string;
  readonly referenceHash: string;
  readonly state: PairingState;
  readonly wrongCodes: number;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  /** The name a server was ordered with (ADR 0044), kept for it; null without an order. */
  readonly orderedName: string | null;
  /** What `orderedAddresses` read of its provider; empty until it is known. */
  readonly orderedAddresses: readonly string[];
}

/** What a server says of itself. Shown to the administrator, and never trusted. */
export interface CandidateFacts {
  readonly hostname: string;
  readonly system: string;
  readonly architecture: string;
  readonly processors: number;
  readonly memoryBytes: number;
  readonly diskFreeBytes: number;
  readonly diskTotalBytes: number;
}

/** A server that presented itself to a pairing: only the hash of its secret is kept. */
export interface PairingCandidate {
  readonly id: string;
  readonly organizationId: string;
  readonly pairingId: string;
  readonly secretHash: string;
  /** Shown by the server's terminal, never by the page: whoever types it can read that terminal. */
  readonly code: string;
  /** Where the request came from, as the control plane saw it. */
  readonly sourceAddress: string | null;
  readonly facts: CandidateFacts;
  readonly state: CandidateState;
  /** The name and the public address an administrator confirmed; null before. */
  readonly name: string | null;
  readonly publicAddress: string | null;
  readonly presentedAt: Date;
  /** Where its installation is, as its installer says; null before it began. */
  readonly step: PairingStep | null;
  /** The installer stopped at that step. The same command, run again, goes on. */
  readonly stopped: boolean;
  /** The join token it was given against its secret. */
  readonly joinTokenId: string | null;
  /** The node it became, once its agent used that token. */
  readonly nodeId: string | null;
}

export function generatePairingReference(): string {
  return randomBytes(16).toString('base64url');
}

/** Syntactic check before any lookup, so malformed input never reaches the database. */
export function isPairingReference(value: string): boolean {
  return REFERENCE.test(value);
}

/** Six letters no other server of the pairing has. */
export function freshPairingCode(
  taken: readonly string[],
  draw: (max: number) => number = randomInt,
): string {
  for (;;) {
    const letters = Array.from({ length: 6 }, () => CODE_LETTERS.charAt(draw(CODE_LETTERS.length)));
    const code = `${letters.slice(0, 3).join('')}-${letters.slice(3).join('')}`;
    if (!taken.includes(code)) return code;
  }
}

/** The code a person typed, whatever the case, the spaces and the dash; undefined for no code. */
export function readPairingCode(typed: string): string | undefined {
  if (typed.length > LONGEST_TYPED_CODE) return undefined;
  const letters = typed.toUpperCase().replace(/[\s\p{Pd}]/gu, '');
  return SIX_LETTERS.test(letters) ? `${letters.slice(0, 3)}-${letters.slice(3)}` : undefined;
}

export function pairingOpen(pairing: ServerPairing, now: Date): boolean {
  return pairing.state === 'open' && pairing.expiresAt.getTime() > now.getTime();
}

/** Why one more server cannot present itself; undefined when it can. */
export function closedToServers(
  pairing: ServerPairing | undefined,
  servers: number,
  now: Date,
): 'unavailable' | 'full' | undefined {
  if (!pairing || !pairingOpen(pairing, now)) return 'unavailable';
  return servers >= MAX_CANDIDATES ? 'full' : undefined;
}

/** Whether a server may install and ask for its join token: accepted, and within its hour. */
export function installs(
  pairing: ServerPairing | undefined,
  candidate: PairingCandidate | undefined,
  now: Date,
): boolean {
  return (
    pairing?.state === 'confirmed' &&
    candidate?.state === 'confirmed' &&
    candidate.nodeId === null &&
    pairing.expiresAt.getTime() > now.getTime()
  );
}

/** An IPv6 network as providers give one to a server. */
const NETWORK = /^([0-9a-fA-F:]{2,45})\/64$/;

/**
 * The addresses of an ordered server, as its provider gives them (ADR 0044), in canonical text: an
 * IPv4 address, and an IPv6 network of 64 bits whose every address is the server's. A private one
 * says nothing of who calls: it is left out, as is whatever is not an address.
 */
export function orderedAddresses(
  given: { readonly ipv4: string | null; readonly ipv6: string | null },
  isPublic: (address: string) => boolean,
): string[] {
  const ipv4 = given.ipv4 === null ? undefined : canonicalIpAddress(given.ipv4);
  const ipv6 = canonicalIpAddress(NETWORK.exec(given.ipv6 ?? '')?.[1] ?? '');
  return [
    ...(ipv4 && isIP(ipv4) === 4 && isPublic(ipv4) ? [ipv4] : []),
    ...(ipv6 && isIP(ipv6) === 6 && isPublic(ipv6) ? [`${ipv6}/64`] : []),
  ];
}

/** Whether a request came from one of the addresses that `orderedAddresses` read. */
export function cameFrom(source: string | null, addresses: readonly string[]): boolean {
  const family = isIP(source ?? '');
  if (source === null || family === 0) return false;
  const known = new BlockList();
  for (const address of addresses) {
    const [network] = address.split('/');
    if (network === address) known.addAddress(address, 'ipv4');
    else known.addSubnet(network, 64, 'ipv6');
  }
  return known.check(source, family === 4 ? 'ipv4' : 'ipv6');
}

export type CodeVerdict =
  | { readonly kind: 'found'; readonly candidate: PairingCandidate }
  /** `left` codes can still be wrong; at 0 the pairing ends. */
  | { readonly kind: 'wrong'; readonly left: number }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'closed' };

/** Which server a typed code designates. What is not six of the letters costs no attempt. */
export function resolveCode(
  pairing: ServerPairing,
  candidates: readonly PairingCandidate[],
  typed: string,
  now: Date,
): CodeVerdict {
  if (!pairingOpen(pairing, now)) return { kind: 'closed' };
  const code = readPairingCode(typed);
  if (!code) return { kind: 'unreadable' };
  const candidate = candidates.find((one) => one.state === 'waiting' && one.code === code);
  if (candidate) return { kind: 'found', candidate };
  return { kind: 'wrong', left: Math.max(0, MAX_WRONG_CODES - pairing.wrongCodes - 1) };
}

/** Letters, digits and the marks of a host name: what a terminal or a page shows as it is. */
export const CANDIDATE_HOSTNAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,252})$/;
export const CANDIDATE_SYSTEM = /^[A-Za-z0-9][A-Za-z0-9 ._()/+-]{0,63}$/;
export const CANDIDATE_ARCHITECTURES = ['x86_64', 'aarch64'] as const;
export const MAX_PROCESSORS = 4096;

const wholeNumber = (value: unknown, min: number, max: number): boolean =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const text = (value: unknown, shape: RegExp): boolean =>
  typeof value === 'string' && shape.test(value);

const FACTS: Readonly<Record<keyof CandidateFacts, (value: unknown) => boolean>> = {
  hostname: (value) => text(value, CANDIDATE_HOSTNAME),
  system: (value) => text(value, CANDIDATE_SYSTEM),
  architecture: (value) => CANDIDATE_ARCHITECTURES.some((known) => known === value),
  processors: (value) => wholeNumber(value, 1, MAX_PROCESSORS),
  memoryBytes: (value) => wholeNumber(value, 1, Number.MAX_SAFE_INTEGER),
  diskFreeBytes: (value) => wholeNumber(value, 0, Number.MAX_SAFE_INTEGER),
  diskTotalBytes: (value) => wholeNumber(value, 1, Number.MAX_SAFE_INTEGER),
};

/** The facts of a server, complete and bounded; anything else refuses the whole request. */
export function candidateFacts(input: Readonly<Record<string, unknown>>): CandidateFacts {
  const known = Object.entries(FACTS);
  const wrong = known.find(([key, valid]) => !valid(input[key]))?.[0];
  if (wrong !== undefined || Object.keys(input).length !== known.length)
    // The name of the fact only: its value may carry anything.
    throw new InvalidInputError(
      'pairing_facts_invalid',
      'What the server says of itself is not valid.',
      wrong === undefined ? {} : { fact: wrong },
    );
  return Object.fromEntries(known.map(([key]) => [key, input[key]])) as unknown as CandidateFacts;
}
