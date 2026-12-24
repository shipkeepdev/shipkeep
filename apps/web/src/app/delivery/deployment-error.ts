import { type Text } from './deployment-view';

/** What an application with volumes was refused by the server that holds them (ADR 0038). */
const PINNED =
  /^The volumes of this application are on (\S+), so it runs only there, and that server cannot take it now: /;

/**
 * What the only server lacks, for an application that could run on any (SPEC 6). A CPU message of
 * before ADR 0041 counted the whole limit: it is not matched, and stays as it was written.
 */
const SHORT =
  /^No node can run replica (\d+) of (\d+) \(([^\s:]+): not enough free (CPU|memory): a replica reserves (\S+ (?:CPU(?=,)|MiB))(?:(?<=CPU), a quarter of its limit,)? and (\S+ \S+) is left; [^:]+\)\.$/;

/** A limit that no server of that size can give, however free it is (ADR 0041). */
const ABOVE =
  /^No node can run replica (\d+) of (\d+) \(([^\s:]+): a replica's limit of (\S+ CPU) is above the (\S+ CPU) it has for applications; [^:]+\)\.$/;

/** The same, for a server that has none at all to give. */
const NONE =
  /^No node can run replica (\d+) of (\d+) \(([^\s:]+): it has no (CPU|memory) for applications: [^:]+\)\.$/;

/** The server that builds has an agent that would ignore `build.target` (ADR 0030). */
const STAGE = /^The agent of (\S+) is too old for build\.target: /;

/**
 * Why a deployment failed, as a text to translate: the name of the server goes into the values,
 * so that the sentence around it has its French copy. Any other message is its own text.
 */
export function deploymentError(message: string): Text {
  const short = SHORT.exec(message);
  if (short) {
    const [, replica, replicas, server, what, reserved, left] = short;
    return {
      t:
        what === 'CPU'
          ? 'No server can run replica {replica} of {replicas}. {server} does not have enough free CPU: a replica reserves {reserved}, a quarter of its limit, and {left} is left. Lower resources.cpu, or place the application on another server.'
          : 'No server can run replica {replica} of {replicas}. {server} does not have enough free memory: a replica reserves {reserved} and {left} is left. Lower resources.memory, or place the application on another server.',
      values: { replica, replicas, server, reserved, left },
    };
  }
  const above = ABOVE.exec(message);
  if (above) {
    const [, replica, replicas, server, reserved, left] = above;
    return {
      t: "No server can run replica {replica} of {replicas}. A replica's limit is {reserved}, above the {left} that {server} has for applications. Lower resources.cpu, or place the application on another server.",
      values: { replica, replicas, server, reserved, left },
    };
  }
  const none = NONE.exec(message);
  if (none) {
    const [, replica, replicas, server, what] = none;
    return {
      t:
        what === 'CPU'
          ? 'No server can run replica {replica} of {replicas}. {server} has no CPU for applications: its agent reported none, or the control plane keeps all of it.'
          : 'No server can run replica {replica} of {replicas}. {server} has no memory for applications: its agent reported none, or the control plane keeps all of it.',
      values: { replica, replicas, server },
    };
  }
  const old = STAGE.exec(message)?.[1];
  if (old) {
    return {
      t: message.replace(`The agent of ${old} is`, 'The agent of {server} is'),
      values: { server: old },
    };
  }
  const server = PINNED.exec(message)?.[1];
  return server
    ? { t: message.replace(`are on ${server},`, 'are on {server},'), values: { server } }
    : { t: message };
}
