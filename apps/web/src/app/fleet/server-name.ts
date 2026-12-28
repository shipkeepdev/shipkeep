import type { Text } from './server-view';

/** What the API takes as the name of a server. */
export const SERVER_NAME = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
export const MAX_SERVER_NAME = 40;

export const NAME_RULE: Text = {
  t: 'Name it with 3 to 40 lowercase letters, digits and hyphens, a letter first.',
};

/** What a refused name says beside its field; undefined for a refusal that is not about it. */
export function nameProblem(code: string | null): Text | undefined {
  if (code === 'node_name_taken') return { t: 'Another server has this name.' };
  if (code === 'node_name_invalid') return NAME_RULE;
  if (code === 'node_name_changed')
    return { t: 'Someone else changed this name meanwhile. Reload the page to see it.' };
  return undefined;
}
