import { ConflictError } from '@shipkeep/domain';

/** A volume a server stores, as its removal names it. */
export interface NodeVolume {
  readonly id: string;
  readonly name: string;
  /** The application or the database that uses it; null once it is deleted. */
  readonly owner: string | null;
}

/** Volumes a refusal names: the rest is counted. */
const NAMED = 10;

/** Whether `named` holds the id of each volume of the server, once, and nothing else. */
export function namesEveryVolume(held: readonly NodeVolume[], named: readonly string[]): boolean {
  const ids = new Set(named);
  return (
    named.length === held.length &&
    ids.size === held.length &&
    held.every((volume) => ids.has(volume.id))
  );
}

/**
 * The removal of a server leaves the data of its volumes on its disk, where Shipkeep no longer
 * reaches it (ADR 0038, section 8). Whoever asks for it names them, so that nobody learns it after.
 */
export function nodeHoldsVolumes(server: string, held: readonly NodeVolume[]): ConflictError {
  const names = held
    .slice(0, NAMED)
    .map(({ name, owner }) => (owner === null ? name : `${owner}/${name}`))
    .join(', ');
  const more = held.length > NAMED ? ` and ${String(held.length - NAMED)} more` : '';
  return new ConflictError(
    'node_holds_volumes',
    held.length
      ? `The server ${server} stores the volumes ${names}${more}. Their data would stay on its disk, out of reach of Shipkeep. To remove the server, name each of them, and only them, under "volumes".`
      : `The server ${server} stores none of the volumes this request names. Read them again before removing it.`,
  );
}
