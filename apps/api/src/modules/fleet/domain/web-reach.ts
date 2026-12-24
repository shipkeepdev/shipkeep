/**
 * Whether a server answers from the internet on the ports of the web (#973). An application can be
 * healthy on its server while a firewall, the server's or the provider's, drops its visitors.
 */
export const WEB_PORTS = [80, 443] as const;
export type WebPort = (typeof WEB_PORTS)[number];

/**
 * What a connection from the control plane to one port got:
 * - `open`: something accepted it;
 * - `refused`: the machine answered that nothing listens there, so the connection reached it;
 * - `silent`: nothing came back in time, or something on the way refused it: a firewall, usually;
 * - `unknown`: the control plane could not ask, for instance over IPv6 when it has none.
 */
export const PORT_STATES = ['open', 'refused', 'silent', 'unknown'] as const;
export type PortState = (typeof PORT_STATES)[number];

export interface AddressReach {
  readonly address: string;
  readonly http: PortState;
  readonly https: PortState;
}

/** `closed` as soon as one port of one address stays silent; `unknown` when nothing was learned. */
export type ReachState = 'reached' | 'closed' | 'unknown';

/**
 * The verdict on a server. A refused port counts as reached: before its first application a server
 * has nothing that listens there, and its firewalls are already seen to be open.
 */
export function serverReach(addresses: readonly AddressReach[]): ReachState {
  const states = addresses.flatMap(({ http, https }) => [http, https]);
  if (states.includes('silent')) return 'closed';
  return states.some((state) => state !== 'unknown') ? 'reached' : 'unknown';
}

/**
 * The ports, among those an address of a running application needs, that let no visitor in. Its
 * server listens on both once an application runs, so a refused port is as closed as a silent one.
 */
export function closedWebPorts(
  addresses: readonly AddressReach[],
  needed: readonly WebPort[],
): WebPort[] {
  return needed.filter((port) =>
    addresses.some((reach) => ['silent', 'refused'].includes(portState(reach, port))),
  );
}

/** Whether a visitor gets through to one of the ports needed, on one address at least. */
export function answersOn(addresses: readonly AddressReach[], needed: readonly WebPort[]): boolean {
  return addresses.some((reach) => needed.some((port) => portState(reach, port) === 'open'));
}

function portState(reach: AddressReach, port: WebPort): PortState {
  return port === 80 ? reach.http : reach.https;
}
