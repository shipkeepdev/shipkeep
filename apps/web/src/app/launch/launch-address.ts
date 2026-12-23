import { type FleetNode, runsApplications } from '../fleet/fleet-api';
import { type Text } from '../fleet/server-view';

/** Where an application with `auto_domain` will answer, from what its servers have (ADR 0039). */
export interface AddressOutlook {
  readonly kind: 'https' | 'test' | 'none' | 'depends' | 'no-server' | 'unknown';
  readonly text: Text;
  /** The server to set up for a better answer, when there is only one to choose. */
  readonly server?: { readonly id: string; readonly name: string };
}

/** `nodes` is null for an account that does not see the servers. */
export function addressOutlook(nodes: readonly FleetNode[] | null): AddressOutlook {
  if (!nodes)
    return { kind: 'unknown', text: { t: 'Its page shows its address once it is deployed.' } };
  const servers = nodes.filter((node) => node.status === 'ready' && runsApplications(node));
  const first = servers.at(0);
  if (!first)
    return {
      kind: 'no-server',
      text: { t: 'No server is ready to run it: add one first, or its deployment fails.' },
    };
  const kinds = new Set(servers.map(kindOf));
  const only = servers.length === 1 ? { server: { id: first.id, name: first.name } } : {};
  if (kinds.size > 1)
    return {
      kind: 'depends',
      text: {
        t: 'Its address depends on the server that runs it: HTTPS where the server has a domain for applications, a test address in plain HTTP elsewhere.',
      },
    };
  switch (kindOf(first)) {
    case 'https':
      return {
        kind: 'https',
        text:
          servers.length === 1
            ? {
                t: 'It answers in HTTPS, under {domain}.',
                values: { domain: first.applicationDomain ?? '' },
              }
            : { t: 'It answers in HTTPS, under the domain of the server that runs it.' },
      };
    case 'test':
      return {
        kind: 'test',
        ...only,
        text: {
          t: 'It answers on a test address in plain HTTP: nothing is encrypted. Give the server a domain for applications to have HTTPS.',
        },
      };
    default:
      return {
        kind: 'none',
        ...only,
        text: { t: 'It gets no address: its server has no public address yet.' },
      };
  }
}

function kindOf(node: FleetNode): 'https' | 'test' | 'none' {
  if (node.applicationDomain) return 'https';
  return node.publicAddresses.length ? 'test' : 'none';
}
