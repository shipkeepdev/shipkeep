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

/** A backup or a restore goes on, whatever the state says: what shows it is read again soon. */
export const goesOn = ({ backup, restore }: Pick<Database, 'backup' | 'restore'>): boolean =>
  backup.underway || restore?.endedAt === null;

/** The states of a restore whose data serves. */
export const SERVES: ReadonlySet<string> = new Set(['redeploying', 'succeeded', 'incomplete']);

/** Why an application does not reach a database that moved, after its name. */
const APART: ReadonlyMap<string, string> = new Map([
  ['deployment_failed', 'its deployment failed'],
  ['maintenance', 'it is in maintenance'],
  ['quota', 'a quota refused its deployment'],
  ['volumes', 'its volumes are on another server'],
  ['room', 'that server has no room for it'],
  [
    'server_away',
    'the server it runs on does not answer: it is deployed again by itself once that server is back',
  ],
]);
export const apartText = (reason: string): string =>
  APART.get(reason) ?? 'it could not be deployed again';

export interface RestoreNotice extends Text {
  /** A restore that did not hold, or did not wholly. */
  readonly warns?: true;
  /** Why, as the control plane writes it. */
  readonly failure?: string;
  /** The applications that do not reach the database. */
  readonly applications?: readonly { readonly name: string; readonly why: string }[];
}

/** What a database says of its last restore: while it goes on, and when it did not hold. */
export function restoreNotice(database: Pick<Database, 'state' | 'restore'>): RestoreNotice | null {
  const { state, restore } = database;
  if (!restore) return null;
  const values = { at: shortDate(restore.createdAt) };
  if (!restore.inPlace) {
    if (state === 'restoring')
      return {
        t: 'It is being filled with its backup since {at}. Apps can connect once it holds all of it.',
        values,
      };
    return state === 'stopped' && isUnrestored(database)
      ? { t: 'It does not hold its backup yet. Starting it restores the backup again.' }
      : null;
  }
  switch (restore.state) {
    case 'restoring':
      return {
        t: 'A backup is being restored beside it since {at}. This database goes on until that data is whole, and nothing else can be asked of it.',
        values,
      };
    case 'switching':
      return {
        t: 'It moves to the restored data: apps are disconnected for the time of a restart.',
      };
    case 'redeploying':
      return {
        t: 'The restored data serves. The apps that its new server left out of reach are being deployed again.',
      };
    case 'incomplete':
      return {
        t: 'The restored data serves, but these apps do not reach this database:',
        warns: true,
        applications: restore.applications.map(({ name, reason }) => ({
          name,
          why: apartText(reason),
        })),
      };
    case 'failed':
      // Once neither runs, its own failure says both reasons.
      return state === 'failed' || restore.failure === null
        ? null
        : {
            t: 'The restore asked on {at} did not hold: this database has the data it had.',
            values,
            warns: true,
            failure: restore.failure,
          };
    case 'succeeded':
      return null;
  }
}

/** Servers that may still run it as it was, since they do not answer (ADR 0038, section 7). */
export const formerServers = ({
  formerServers: servers,
}: Pick<Database, 'formerServers'>): Text | null =>
  servers.length
    ? {
        t: '{servers} does not answer, and may still run this database as it was before its restore: apps there may still write to the old data. Shipkeep stops it as soon as that server is back.',
        values: { servers: servers.map(({ name }) => name).join(', ') },
      }
    : null;
