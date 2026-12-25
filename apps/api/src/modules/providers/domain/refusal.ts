import { ConflictError } from '@shipkeep/domain';

/** Why a provider did not do what was asked. Nothing was bought, and nothing deleted. */
export const REFUSALS = {
  /** Not a key of the provider, or no longer. */
  key_unknown:
    'Hetzner does not know this key. Create another one in its console, and connect it again.',
  key_reads_only: 'This key only reads. Create one with the "Read & Write" permission.',
  /** The account reached the number of servers the provider allows it. */
  limit_reached:
    'Your Hetzner account cannot have more servers. Ask for a higher limit in its console.',
  sold_out: 'Hetzner has none left of this type in this place. Choose another type or place.',
  name_taken: 'Your Hetzner project already has a server with this name.',
  /** Too many requests, a maintenance or another change under way. */
  busy: 'Hetzner cannot take the request now. Try again in a moment.',
  refused: 'Hetzner refused the request.',
  /** The answer was lost, and no server came of it. */
  not_created: 'Hetzner did not create the server. Nothing was ordered.',
  /** What keeps a server from being deleted: it goes on costing. */
  protected:
    'This server is protected against deletion at Hetzner. Remove the protection in its console, then try again.',
  not_connected:
    'Hetzner is not connected any more. Connect it again, or delete the server in its console.',
  server_unseen:
    'The key that is connected now does not show this server: it may be deleted already, or be in another project. Look in the console of Hetzner.',
  server_not_ours:
    'This server no longer carries the label that Shipkeep gave it, so it was left alone. Delete it in the console of Hetzner.',
  unanswered: 'Hetzner never answered. Look in its console whether the server is still there.',
} as const;

export type Refusal = keyof typeof REFUSALS;

export function refusal(reason: Refusal): ConflictError {
  return new ConflictError(`provider_${reason}`, REFUSALS[reason]);
}

/**
 * What an answer in the 400s of Hetzner means, by its status and the code of its body. Undefined
 * when it does not say whether the request was carried out.
 */
export function refusalOf(status: number, code: string | undefined): Refusal | undefined {
  switch (code) {
    case 'unauthorized':
      return 'key_unknown';
    case 'resource_limit_exceeded':
      return 'limit_reached';
    case 'resource_unavailable':
    case 'placement_error':
      return 'sold_out';
    case 'uniqueness_error':
      return 'name_taken';
    case 'protected':
      return 'protected';
    case 'rate_limit_exceeded':
    case 'maintenance':
    case 'conflict':
    case 'locked':
      return 'busy';
    // "Error within a service": the only one of the 400s that does not blame the request.
    case 'service_error':
      return undefined;
    default:
  }
  if (status === 401) return 'key_unknown';
  // Without a code of Hetzner, something on the way refused.
  if (status === 403 && code !== undefined) return 'key_reads_only';
  if (status === 429) return 'busy';
  // The request may still be carried out behind a proxy that stopped waiting for its answer.
  return status >= 400 && status < 500 && status !== 408 ? 'refused' : undefined;
}
