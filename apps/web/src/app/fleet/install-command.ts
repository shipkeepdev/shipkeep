import { DOCUMENT } from '@angular/common';
import { inject, Injectable } from '@angular/core';

import { IDENTITY_FETCH } from '../identity/identity-api';

import type { JoinToken, OpenedPairing } from './fleet-api';

type Gateway = Pick<JoinToken, 'gatewayAddress' | 'caFingerprint'>;
interface Pins {
  readonly installer: string;
  readonly amd64: string;
  readonly arm64: string;
}

/** Only public, strictly validated pins and addresses can enter a displayed shell command. */
function verifiedPins(origin: string, manifest: unknown, token: Gateway): Pins {
  const pins = manifest as Record<string, unknown> | null;
  if (
    /\s/.test(origin + token.gatewayAddress + token.caFingerprint) ||
    !/^https:\/\/([A-Za-z0-9.-]+|\[[A-Fa-f0-9:]+\])(:[0-9]{1,5})?$/.test(origin) ||
    !pins ||
    !['installer', 'amd64', 'arm64'].every(
      (key) =>
        typeof pins[key] === 'string' &&
        pins[key].length === 64 &&
        /^[a-f0-9]{64}$/.test(pins[key]),
    ) ||
    !/^([A-Za-z0-9.-]+|\[[A-Fa-f0-9:]+\]):[0-9]{1,5}$/.test(token.gatewayAddress) ||
    !/^sha256:[a-f0-9]{64}$/.test(token.caFingerprint)
  )
    throw new Error('Verified installer requires HTTPS and valid build artifacts.');
  return pins as unknown as Pins;
}

/**
 * What the command of a pairing pins (ADR 0043): the first half of the SHA-256 of the gateway's
 * address, the CA fingerprint and the agent's checksums, in base64url. `pins_digest` in
 * deploy/install.sh computes the same one from what the control plane answers to the server.
 */
export async function pinsDigest(
  { gatewayAddress, caFingerprint }: Gateway,
  { amd64, arm64 }: Pick<Pins, 'amd64' | 'arm64'>,
): Promise<string> {
  const text = ['shipkeep-pins-1', gatewayAddress, caFingerprint, amd64, arm64, ''].join('\n');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(digest).subarray(0, 16)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

export interface PairingInstall {
  /** The lines to run on the server. They hold no secret. */
  readonly command: string;
  /** The same lines as a first-boot script, for a server that a provider is about to create. */
  readonly firstBoot: string;
  /** The address of the script they run, which a browser displays. */
  readonly script: string;
}

/** The command that makes a server present itself (ADR 0043). */
export async function pairingCommand(
  origin: string,
  manifest: unknown,
  opened: Pick<OpenedPairing, 'gatewayAddress' | 'caFingerprint' | 'reference'>,
): Promise<PairingInstall> {
  const pins = verifiedPins(origin, manifest, opened);
  if (!/^[A-Za-z0-9_-]{22}$/.test(opened.reference)) throw new Error('Invalid reference.');
  const script = `${origin}/install/${pins.installer.slice(0, 12)}.sh`;
  // Some shells read the brackets of an IPv6 address as a file pattern.
  const word = (value: string) => (value.includes('[') ? `'${value}'` : value);
  const command = [
    'cd "$(mktemp -d)"',
    `curl -fsSo install.sh ${word(script)}`,
    `echo '${pins.installer}  install.sh' | sha256sum -c &&`,
    `sudo bash install.sh --origin ${word(origin)} --pairing ${opened.reference}.${await pinsDigest(opened, pins)}`,
  ].join('\n');
  // cloud-init runs what starts with an interpreter, as root, once.
  return { script, command, firstBoot: `#!/bin/bash\n${command}` };
}

/** The command that asks for a join token, for scripts. */
export function installCommand(origin: string, manifest: unknown, token: Gateway): string {
  const { installer, amd64, arm64 } = verifiedPins(origin, manifest, token);
  // The cleanup runs whatever happened, and the command ends with the status of the step that
  // failed: a download, a checksum mismatch (said in words, nothing is run) or the installer.
  return (
    `shipkeep_install_dir=$(mktemp -d) && {\n` +
    `curl --fail --show-error --proto '=https' --max-time 60 -o "$shipkeep_install_dir/install.sh" '${origin}/install/install-${installer}.sh' &&\n` +
    `{ printf '%s  %s\\n' '${installer}' "$shipkeep_install_dir/install.sh" | sha256sum --check --status || { echo 'shipkeep: installer checksum mismatch, nothing was run' >&2; false; }; } &&\n` +
    `sudo bash "$shipkeep_install_dir/install.sh" --control-plane '${token.gatewayAddress}' --ca-fingerprint '${token.caFingerprint}' --origin '${origin}' --amd64-sha256 '${amd64}' --arm64-sha256 '${arm64}'\n` +
    `shipkeep_install_status=$?; rm -rf -- "$shipkeep_install_dir"; (exit "$shipkeep_install_status"); }`
  );
}

/** Checks the origin and the manifest before anything is asked of the API. */
const PROBE: Gateway = {
  gatewayAddress: 'check.example.com:7443',
  caFingerprint: `sha256:${'0'.repeat(64)}`,
};

@Injectable({ providedIn: 'root' })
export class InstallCommand {
  private readonly origin = inject(DOCUMENT).location.origin;
  private readonly send = inject(IDENTITY_FETCH);

  /** Fails where only the manual setup works: without HTTPS, or in a development build. */
  async load(): Promise<(token: JoinToken) => string> {
    const manifest = await this.manifest();
    return (token) => installCommand(this.origin, manifest, token);
  }

  /** The same for a pairing, whose command also needs the browser's SHA-256. */
  async pairing(): Promise<(opened: OpenedPairing) => Promise<PairingInstall>> {
    const manifest = await this.manifest();
    await pairingCommand(this.origin, manifest, { ...PROBE, reference: 'A'.repeat(22) });
    return (opened) => pairingCommand(this.origin, manifest, opened);
  }

  private async manifest(): Promise<unknown> {
    const response = await this.send(
      new Request(`${this.origin}/install/manifest.json`, {
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(10000),
      }),
    );
    if (!response.ok) throw new Error('Installer artifacts are unavailable.');
    const manifest: unknown = await response.json();
    verifiedPins(this.origin, manifest, PROBE);
    return manifest;
  }
}
