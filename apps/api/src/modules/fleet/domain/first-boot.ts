import { createHash } from 'node:crypto';

import { isPairingReference } from './server-pairing';

/** The checksums of the installer and of the agents that this control plane serves. */
export interface InstallerPins {
  readonly installer: string;
  readonly amd64: string;
  readonly arm64: string;
}

/** What the command of a pairing leads to, beside the panel itself. */
export interface PairingTarget {
  readonly gatewayAddress: string;
  readonly caFingerprint: string;
}

const SHA256 = /^[a-f0-9]{64}$/;
const ORIGIN = /^https:\/\/(?:[A-Za-z0-9.-]+|\[[A-Fa-f0-9:]+\])(?::[0-9]{1,5})?$/;
const GATEWAY = /^(?:[A-Za-z0-9.-]+|\[[A-Fa-f0-9:]+\]):[0-9]{1,5}$/;
const FINGERPRINT = /^sha256:[a-f0-9]{64}$/;

/** The checksums of a build, or undefined when it has none. */
export function installerPins(manifest: unknown): InstallerPins | undefined {
  if (typeof manifest !== 'object' || manifest === null) return undefined;
  const { installer, amd64, arm64 } = manifest as Record<string, unknown>;
  const valid = (value: unknown): value is string =>
    typeof value === 'string' && SHA256.test(value);
  return valid(installer) && valid(amd64) && valid(arm64) ? { installer, amd64, arm64 } : undefined;
}

/**
 * What the command of a pairing pins (ADR 0043). `pins_digest` in deploy/install.sh computes the
 * same one from what the control plane answers to the server, and so does the page.
 */
export function pinsDigest(
  { gatewayAddress, caFingerprint }: PairingTarget,
  { amd64, arm64 }: InstallerPins,
): string {
  const text = ['shipkeep-pins-1', gatewayAddress, caFingerprint, amd64, arm64, ''].join('\n');
  return createHash('sha256').update(text).digest().subarray(0, 16).toString('base64url');
}

/**
 * The first-boot script of a server that a provider is about to create (ADR 0044): the lines the
 * page shows for a pairing, with an interpreter. It holds no secret: the provider keeps it, and the
 * server can read it. Undefined when something in it is not what a shell line can hold: without
 * HTTPS, or in a development build, there is no such command.
 */
export function firstBootScript(
  origin: string,
  pins: InstallerPins,
  target: PairingTarget,
  reference: string,
): string | undefined {
  if (
    !ORIGIN.test(origin) ||
    !GATEWAY.test(target.gatewayAddress) ||
    !FINGERPRINT.test(target.caFingerprint) ||
    !isPairingReference(reference)
  )
    return undefined;
  // Some shells read the brackets of an IPv6 address as a file pattern.
  const word = (value: string) => (value.includes('[') ? `'${value}'` : value);
  return [
    '#!/bin/bash',
    'cd "$(mktemp -d)"',
    `curl -fsSo install.sh ${word(`${origin}/install/${pins.installer.slice(0, 12)}.sh`)}`,
    `echo '${pins.installer}  install.sh' | sha256sum -c &&`,
    `sudo bash install.sh --origin ${word(origin)} --pairing ${reference}.${pinsDigest(target, pins)}`,
  ].join('\n');
}
