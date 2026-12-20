import { shortDate } from '../dashboard/format';
import { type Text } from '../delivery/deployment-view';

import { type Backup, type Database } from './database-api';

/** What a backup needs to be restored: an archive, and a storage that can still be read. */
export const isRestorable = ({
  state,
  destination,
}: {
  readonly state: Backup['state'];
  readonly destination: Pick<Backup['destination'], 'targetId'>;
}): boolean => state === 'succeeded' && destination.targetId !== null;

/** A database created from a backup that does not hold it: starting it restores that one again. */
export const isUnrestored = ({ state, restore }: Pick<Database, 'state' | 'restore'>): boolean =>
  (state === 'failed' || state === 'stopped') &&
  restore?.inPlace === false &&
  restore.state === 'failed';

/** What a database that is being filled, or still waits for its backup, says about it. */
export function restoreNotice(database: Pick<Database, 'state' | 'restore'>): Text | null {
  const { state, restore } = database;
  if (!restore) return null;
  if (state === 'restoring')
    return {
      t: 'It is being filled with its backup since {at}. Apps can connect once it holds all of it.',
      values: { at: shortDate(restore.createdAt) },
    };
  if (state === 'stopped' && isUnrestored(database))
    return { t: 'It does not hold its backup yet. Starting it restores the backup again.' };
  return null;
}
