import { Inject, Injectable } from '@nestjs/common';
import { NotFoundError, type Secret } from '@shipkeep/domain';

import type { CopyToSign, SignedPart } from '../../fleet/application/transfer-signing';
import { type Backup, firstLine } from '../domain/backup';
import { archiveRanges, assertRestorable, restoredTargetRemoved } from '../domain/restore';

import {
  type ArchivePlace,
  BACKUP_STORAGE,
  BACKUP_STORE,
  BACKUP_TARGET_STORE,
  BACKUP_TRANSACTION,
  type BackupScope,
  type BackupStorage,
  type BackupStore,
  type BackupTargetStore,
  type BackupTransaction,
  RESTORE_STORE,
  RESTORE_TEST_STORE,
  type RestoreStore,
  type RestoreTestStore,
} from './ports';

/** What a server needs to read a backup back: fields of `RestoreDatabase` and `RestoreVolume`. */
export interface RestoredArchive {
  readonly s3Target: {
    readonly endpointHost: string;
    readonly objectKey: string;
    readonly identity: string;
    readonly firstLine: string;
    readonly partSizeBytes: bigint;
  };
  readonly expectedSizeBytes: bigint;
  readonly expectedSha256: string;
}

/**
 * A backup as a restore reads it (ADR 0038, section 7), whatever it restores: whether it can be,
 * what its server needs for it, and the addresses that server asks for. `restorable` and `archive`
 * run in the caller's tenant transaction, and refuse with a `ConflictError` whose text is for a
 * person.
 */
@Injectable()
export class BackupRestores {
  constructor(
    @Inject(BACKUP_STORE) private readonly backups: BackupStore,
    @Inject(RESTORE_STORE) private readonly restores: RestoreStore,
    @Inject(RESTORE_TEST_STORE) private readonly tests: Pick<RestoreTestStore, 'byAction'>,
    @Inject(BACKUP_TARGET_STORE) private readonly targets: BackupTargetStore,
    @Inject(BACKUP_STORAGE) private readonly storage: BackupStorage,
    @Inject(BACKUP_TRANSACTION) private readonly transaction: BackupTransaction,
  ) {}

  /**
   * A backup found there which can be restored now, of a database or of a volume: neither it nor its
   * target goes until the transaction ends, and then not before the restore it records has.
   */
  async restorable<S extends Backup['subject']>(
    from: BackupScope,
    id: string,
    subject: S,
    /** Refuses whoever may not read it, before anything about its state is told. */
    authorize?: (backup: Extract<Backup, { readonly subject: S }>) => Promise<void>,
  ): Promise<Extract<Backup, { readonly subject: S }>> {
    await this.targets.lock(from.organizationId);
    const found = await this.backups.find(from, id);
    const backup = found && (await this.backups.lock(id));
    if (!backup || backup.deletedAt || !copied(backup, subject)) throw new NotFoundError('backup');
    await authorize?.(backup);
    assertRestorable(backup);
    await this.opened(backup);
    return backup;
  }

  /** What its server needs, which holds the key of the target: for an action's payload alone. */
  async archive(organizationId: string, backupId: string): Promise<RestoredArchive> {
    const backup = await this.backups.find({ organizationId }, backupId);
    if (!backup) throw new NotFoundError('backup');
    assertRestorable(backup);
    const { place, identity } = await this.opened(backup);
    const range = archiveRanges(backup, 1, 1)?.[0];
    // A backup that succeeded has both: the table says so.
    if (!range || backup.sizeBytes === null || backup.sha256 === null)
      throw new NotFoundError('backup');
    // The server connects to that host alone: the one every address signed for it will name.
    const [part] = await this.storage.signRanges(place, [range], 1);
    return {
      s3Target: {
        endpointHost: new URL(part.url.expose()).host,
        objectKey: backup.objectKey,
        identity: identity.expose(),
        firstLine: firstLine(backup, await this.backups.secret(backup)).expose(),
        partSizeBytes: BigInt(backup.partSizeBytes),
      },
      expectedSizeBytes: BigInt(backup.sizeBytes),
      expectedSha256: backup.sha256,
    };
  }

  /** The addresses that read these parts, for the action of a restore or a test under way. */
  async sign(copy: CopyToSign): Promise<readonly SignedPart[] | null> {
    const { organizationId, actionId, firstPart, count, validForSeconds } = copy;
    const read = await this.transaction.runTenant(organizationId, async () => {
      const restore =
        (await this.restores.byAction(actionId)) ?? (await this.tests.byAction(actionId));
      const backup = restore && (await this.backups.byId(restore.backupId));
      if (!backup?.targetId) return undefined;
      const ranges = archiveRanges(backup, firstPart, count);
      const place = await this.place(backup, backup.targetId);
      return ranges && place && { ranges, place };
    });
    return read ? this.storage.signRanges(read.place, read.ranges, validForSeconds) : null;
  }

  /** The credentials of its target, and the key its archive opens with, both as stored now. */
  private async opened(backup: Backup): Promise<{ place: ArchivePlace; identity: Secret }> {
    const { organizationId, targetId } = backup;
    const place = targetId ? await this.place(backup, targetId) : undefined;
    const identity = targetId ? await this.targets.identity(organizationId, targetId) : undefined;
    if (!place || !identity) throw restoredTargetRemoved();
    return { place, identity };
  }

  private async place(
    { organizationId, objectKey: key }: Backup,
    targetId: string,
  ): Promise<ArchivePlace | undefined> {
    const location = await this.targets.find(organizationId, targetId);
    const credentials = location && (await this.targets.credentials(organizationId, targetId));
    return credentials && { location, credentials, key };
  }
}

function copied<S extends Backup['subject']>(
  backup: Backup,
  subject: S,
): backup is Extract<Backup, { readonly subject: S }> {
  return backup.subject === subject;
}
