import type { Secret } from '@shipkeep/domain';

import type { ObservedState, StopReason } from '../../deployments/domain/observations';
import type { BackupSchedule } from '../../backups/domain/backup-schedule';
import type { BackupStanding } from '../../backups/domain/backups-row';
import type { Restore } from '../../backups/domain/restore';
import type { LastTest, RestoreTest, TestedSoFar } from '../../backups/domain/restore-test';
import type { AgentActions } from '../../fleet/application/agent-actions';
import type {
  Database,
  DatabasePlace,
  DatabaseSize,
  DatabaseState,
  DatabaseTarget,
} from '../domain/database';
import type { RotationProblem } from '../domain/database-rotation';

/** A database as stored, with its place and what its server last said of its container. */
export interface StoredDatabase {
  readonly database: Database;
  readonly place: DatabasePlace;
  /** Null until its agent has seen the container. */
  readonly observed: {
    readonly state: ObservedState;
    readonly stopReason: StopReason | null;
    readonly observedAt: Date;
  } | null;
  /** What its volume held at `measuredAt`; both null before its server measured it. */
  readonly volume: { readonly usedBytes: number | null; readonly measuredAt: Date | null };
  /** Its last restore, ended or not. */
  readonly restore: Restore | null;
  /**
   * The servers where a container that a restore replaced may still run with the old data, since
   * they do not answer.
   */
  readonly formerServers: readonly { readonly id: string; readonly name: string }[];
}
/** A restore in place that has not ended. */
export function restoringInPlace({
  restore,
}: Pick<StoredDatabase, 'restore'>): Restore | undefined {
  return restore?.inPlace && restore.endedAt === null ? restore : undefined;
}
/**
 * One that runs beside the database, or takes over: nothing else changes the database meanwhile.
 * Once the restored data serves, only its applications are still to follow.
 */
export function beingReplaced(stored: Pick<StoredDatabase, 'restore'>): boolean {
  const restore = restoringInPlace(stored);
  return restore !== undefined && restore.state !== 'redeploying';
}
/** It was created from a backup, and does not hold it yet: it is restored before it serves. */
export function unrestored({ restore }: Pick<StoredDatabase, 'restore'>): boolean {
  return restore !== null && !restore.inPlace && restore.state !== 'succeeded';
}

/** What a database's backups come to, with its restore tests (ADR 0038, sections 6 and 7). */
export interface DatabaseBackups extends BackupStanding {
  readonly schedule:
    (NonNullable<BackupStanding['schedule']> & Pick<BackupSchedule, 'restoreTestsSince'>) | null;
  readonly tests: TestedSoFar & {
    /** Its last restore test, ended or not. */
    readonly last: (RestoreTest & LastTest) | null;
  };
}

export interface DatabaseTransaction {
  runTenant<T>(organizationId: string, work: () => Promise<T>): Promise<T>;
}
export const DATABASE_TRANSACTION = Symbol('DatabaseTransaction');

export const DATABASE_STORE = Symbol('DatabaseStore');
/** Managed databases. Every method runs inside `runTenant` for their organization. */
export interface DatabaseStore {
  /**
   * Records a database with its container's allocation and its volume, on the server placement
   * chose. Refused when the environment has an application or a database of that name. `administrator`
   * is the password of its engine's, where that one has any.
   */
  create(database: Database, place: DatabasePlace, administrator?: Secret): Promise<void>;
  /**
   * The password of its engine's administrator, where that one has any: for the actions on the
   * database alone. It is drawn with the database, and a rotation leaves it.
   */
  administrator(database: Pick<Database, 'id' | 'environmentId'>): Promise<Secret | undefined>;
  find(target: DatabaseTarget, id: string): Promise<StoredDatabase | undefined>;
  byId(id: string): Promise<StoredDatabase | undefined>;
  list(target: DatabaseTarget): Promise<StoredDatabase[]>;
  /** Those of the environment with these names, however many it has. */
  named(target: DatabaseTarget, names: readonly string[]): Promise<StoredDatabase[]>;
  /** Those of several environments, by name; at most `limit`. */
  ofEnvironments(environmentIds: readonly string[], limit: number): Promise<StoredDatabase[]>;
  /** Keeps its state as it is read from now on, until the transaction ends. */
  lock(id: string): Promise<void>;
  /**
   * Whether its server may be copying it for a backup: it is then neither stopped nor changed. With
   * `lock` first, no backup starts in between.
   */
  copying(id: string): Promise<boolean>;
  /** Whether a backup may be reading it, and when the last one ended. */
  lastCopy(id: string): Promise<{ readonly underway: boolean; readonly endedAt: Date | null }>;
  /** Those of each of these databases. */
  backups(ids: readonly string[]): Promise<Map<string, DatabaseBackups>>;
  /**
   * Moves the database from the state and operation it was read in; false when another change came
   * first. A new operation has its own number and time.
   */
  move(
    database: Pick<Database, 'id' | 'state' | 'operation'>,
    to: {
      readonly state: DatabaseState;
      readonly failure: string | null;
      readonly operation?: number;
      /** Left out, they stay as they are. */
      readonly image?: string;
      readonly previousImage?: string | null;
      readonly updateFailure?: string | null;
      readonly size?: DatabaseSize;
      readonly previousSize?: DatabaseSize | null;
      readonly resizeFailure?: string | null;
      readonly createdDiskBytes?: number;
      readonly rotationCuts?: boolean;
      readonly rotationFailure?: string | null;
      readonly rotationProblem?: RotationProblem | null;
    },
    now: Date,
  ): Promise<boolean>;
  /** What its server keeps for its container and its volume from now on. */
  reserve(databaseId: string, size: DatabaseSize, now: Date): Promise<void>;
  /**
   * Keeps the confirmation its server checks before it removes the volume, encrypted, until the
   * deletion ends.
   */
  keepConfirmation(database: Database, token: Secret): Promise<void>;
  confirmation(database: Database): Promise<Secret | undefined>;
  /**
   * Deletes a database that is `deleting`, with its logins, its place and the record of the volume
   * it ran on. Those a restore left beside it stay, detached and without an owner.
   */
  delete(id: string, now: Date): Promise<void>;
  /** Records that its server has the volume it runs on; its id the first time, then nothing. */
  volumeMade(databaseId: string, now: Date): Promise<string | undefined>;
  /**
   * Gives the database an empty volume on the same server, of that name in Docker. The one it had
   * is detached, and is called `aside` from then on.
   */
  replaceVolume(
    database: Database,
    aside: string,
    volume: { readonly id: string; readonly dockerName: string },
    now: Date,
  ): Promise<void>;
}

/** A container of a database that nothing uses any more, and that its server has not removed yet. */
export type LeavingContainer = Pick<
  DatabasePlace,
  'allocationId' | 'nodeId' | 'nodeName' | 'nodeRemoved' | 'container'
>;
export const DATABASE_PLACES = Symbol('DatabasePlaces');
/**
 * Where a database is beside the place it is served from, while a restore in place runs and after
 * it. Every method runs inside `runTenant`.
 */
export interface DatabasePlaces {
  /** Records a container that serves nobody, with an empty volume of that name, detached. */
  beside(database: Database, place: DatabasePlace, volumeName: string, now: Date): Promise<void>;
  find(allocationId: string, volumeId: string): Promise<DatabasePlace | undefined>;
  /**
   * Serves the database from `to` rather than `from`: its container gets the names, its volume is
   * the one attached. The volume of `from` is detached, and called `aside` from then on.
   */
  swap(
    database: Database,
    from: DatabasePlace,
    to: DatabasePlace,
    aside: string,
    now: Date,
  ): Promise<void>;
  /** Records that the server of a volume has it; false when that was known. */
  volumeMade(volumeId: string, now: Date): Promise<boolean>;
  /** Nothing uses that container any more: it goes once its server answers. */
  leave(allocationId: string, now: Date): Promise<void>;
  leaving(databaseId: string): Promise<LeavingContainer[]>;
  /** It is gone, or its server was removed and is asked nothing. */
  left(allocationId: string, now: Date): Promise<void>;
  /**
   * The databases that may wait for that server: those with a container to end there, and those
   * whose last restore left applications on a server that did not answer, whichever it was.
   */
  waitingFor(nodeId: string): Promise<string[]>;
}

export interface LoginTarget {
  readonly organizationId: string;
  readonly environmentId: string;
  readonly databaseId: string;
}
/** A login of a database's engine, with its password decrypted. */
export interface DatabaseLogin {
  readonly name: string;
  readonly password: Secret;
  /** Since when containers are given it; null while the engine may not know it yet. */
  readonly givenFrom: Date | null;
  /** Since when a rotation replaced it; null for the one in use. */
  readonly retiredAt: Date | null;
}
/** The login containers are given now. */
export function inUse({ givenFrom, retiredAt }: DatabaseLogin): boolean {
  return givenFrom !== null && retiredAt === null;
}
export const DATABASE_LOGINS = Symbol('DatabaseLogins');
export interface DatabaseLoginStore {
  /** `pending`: kept until `give`, once the engine accepts it. */
  add(
    target: LoginTarget,
    name: string,
    password: Secret,
    now?: Date,
    pending?: boolean,
  ): Promise<void>;
  /** Containers get the pending login from now on; the one they got is retired. */
  give(target: LoginTarget, now: Date): Promise<void>;
  /** Deletes the login that was never given, or those the engine no longer accepts. */
  forget(target: LoginTarget, which: 'pending' | 'retired'): Promise<void>;
  /** Every login the engine accepts, newest first. */
  list(target: LoginTarget): Promise<DatabaseLogin[]>;
}

/** The login containers are given now: there is one for as long as the database exists. */
export async function loginInUse(
  logins: DatabaseLoginStore,
  database: Pick<Database, 'id' | 'organizationId' | 'environmentId'>,
): Promise<DatabaseLogin> {
  const login = (await logins.list({ ...database, databaseId: database.id })).find(inUse);
  if (!login) throw new Error('a database has no login in use');
  return login;
}

export const DATABASE_WAKER = Symbol('DatabaseWaker');
/** Runs a database's operation, with the transaction that asks for it. */
export interface DatabaseWaker {
  wake(organizationId: string, databaseId: string): Promise<void>;
}

export const DATABASE_ACTIONS = Symbol('DatabaseActions');
export type DatabaseActions = Pick<AgentActions, 'enqueue' | 'expireOverdue'>;
