// What a node says of its private network (ADR 0034): the version of the private network set it
// applied, and why it cannot serve a routed network yet.

/** The longest reason recorded: the agent sends a fixed text of at most 200 bytes. */
export const MAX_UNREADY_LENGTH = 200;

/** What is recorded in place of a reason that is not a fixed text of the agent's. */
export const UNREADABLE_UNREADY = 'the agent sent a reason that is not readable text';

/**
 * The reason to record: the agent's text when it is printable ASCII of at most 200 characters, as
 * every reason the agent has is; anything else, never shown as sent, becomes a fixed placeholder.
 * Empty means the node can serve a routed network.
 */
export function recordedUnready(text: string): string {
  return text.length <= MAX_UNREADY_LENGTH && /^[\x20-\x7e]*$/.test(text)
    ? text
    : UNREADABLE_UNREADY;
}
