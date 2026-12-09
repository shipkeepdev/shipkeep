// What a node says of its private network (ADR 0034): the version of the private network set it
// applied, and why it cannot serve a routed network yet.

import { compareVersions, parseReleaseVersion } from './agent-upgrade';

/**
 * Every reason an agent gives for not serving a routed network, as its own fixed texts. The
 * agent's Go tests read this list (privnet and gateway), so that a reason it gains is added here.
 */
export const AGENT_UNREADY_REASONS: ReadonlySet<string> = new Set([
  'this node has no private network',
  "the private network's firewall is not set",
  'the container pool overlaps a network of this server; the control plane must use another pool, or none',
  'the agent lacks CAP_NET_BIND_SERVICE for the internal DNS; run the server installer with --migrate yes',
  "docker's daemon.json does not set bridge-accept-fwmark to 0x1000000/0x1000000; run the server installer with --migrate yes",
]);

/** What is recorded in place of a reason that is not one of the agent's fixed texts. */
export const UNKNOWN_UNREADY = 'the agent gave a reason this control plane does not know';

/**
 * The reason to record: one of the agent's fixed texts as it is, empty when the node can serve a
 * routed network, and a fixed placeholder for anything else, which is never stored as sent: a
 * node writes nothing of its choosing into the audit log.
 */
export function recordedUnready(text: string): string {
  return text === '' || AGENT_UNREADY_REASONS.has(text) ? text : UNKNOWN_UNREADY;
}

/**
 * The last release whose agent says nothing of its private network: its Hello and state reports
 * leave the fields unset, which would read as a node that can serve routed networks.
 */
const LAST_AGENT_WITHOUT_REPORTS = parseReleaseVersion('0.1.0-beta.2');

/**
 * Whether an agent of this version reports its private network. A development build, or no
 * version, does not count: as for the container pool, such a node is never taken as ready.
 */
export function agentReportsPrivateNetwork(agentVersion: unknown): boolean {
  const version = parseReleaseVersion(agentVersion);
  return (
    version !== null &&
    LAST_AGENT_WITHOUT_REPORTS !== null &&
    compareVersions(version, LAST_AGENT_WITHOUT_REPORTS) > 0
  );
}
