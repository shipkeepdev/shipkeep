import { BlockList, isIP } from 'node:net';

import { isPublicAddress } from './public-address';

/** Whether the control plane may connect to an address on a user's behalf. */
export type AddressPolicy = (address: string) => boolean;

/**
 * The only ranges an operator can open: private and shared addresses. Never the loopback or
 * link-local ones, where the control plane itself and a cloud's metadata service answer.
 */
const OPENABLE = [
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['fc00::', 7],
] as const;

/**
 * An operator's list of private networks, `192.168.10.0/24,10.0.0.5/32`, or undefined when an
 * entry is malformed or is not wholly inside a private range.
 */
export function parsePrivateNetworks(text: string): readonly string[] | undefined {
  const networks = text.split(',').map((entry) => entry.trim());
  return networks.every(isOpenable) ? networks : undefined;
}

/** Public addresses, and those of the networks the operator opened (as parsed above). */
export function addressPolicy(networks: readonly string[]): AddressPolicy {
  const opened = new BlockList();
  for (const network of networks) {
    const [address = '', prefix] = network.split('/');
    opened.addSubnet(address, Number(prefix), family(address));
  }
  return (address) =>
    isPublicAddress(address) || (isIP(address) !== 0 && opened.check(address, family(address)));
}

function isOpenable(network: string): boolean {
  const [address = '', prefix = '', ...rest] = network.split('/');
  const version = isIP(address);
  if (!version || rest.length || !/^(0|[1-9][0-9]{0,2})$/.test(prefix)) return false;
  const bits = Number(prefix);
  if (bits > (version === 4 ? 32 : 128)) return false;
  return OPENABLE.some(([base, length]) => {
    if (isIP(base) !== version || bits < length) return false;
    const range = new BlockList();
    range.addSubnet(base, length, family(base));
    return range.check(address, family(address));
  });
}

function family(address: string): 'ipv4' | 'ipv6' {
  return isIP(address) === 6 ? 'ipv6' : 'ipv4';
}
