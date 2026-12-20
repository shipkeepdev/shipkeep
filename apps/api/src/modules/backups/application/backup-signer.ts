import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';

import {
  type CopyToSign,
  type SignedPart,
  TransferSigning,
  type TransferSigner,
} from '../../fleet/application/transfer-signing';

import { BackupRestores } from './backup-restores';
import {
  BACKUP_STORAGE,
  BACKUP_STORE,
  BACKUP_TARGET_STORE,
  BACKUP_TRANSACTION,
  type BackupStorage,
  type BackupStore,
  type BackupTargetStore,
  type BackupTransaction,
} from './ports';

/** The actions that read an archive back. */
const RESTORES: ReadonlySet<string> = new Set(['restoreDatabase', 'restoreVolume']);

/**
 * Signs where the server of a backup writes its next parts (ADR 0038, section 6), or where that of a
 * restore reads them, with the credentials the target has now. Only for the attempt under way, and
 * no more once it was given up: the server then stops. Signing asks the storage nothing.
 */
@Injectable()
export class BackupSigner implements TransferSigner, OnModuleInit {
  constructor(
    @Inject(BACKUP_STORE) private readonly store: BackupStore,
    @Inject(BACKUP_TARGET_STORE) private readonly targets: BackupTargetStore,
    @Inject(BACKUP_STORAGE) private readonly storage: BackupStorage,
    @Inject(BACKUP_TRANSACTION) private readonly transaction: BackupTransaction,
    private readonly signing: TransferSigning,
    private readonly restores: BackupRestores,
  ) {}

  onModuleInit(): void {
    this.signing.use(this);
  }

  async sign(copy: CopyToSign): Promise<readonly SignedPart[] | null> {
    if (RESTORES.has(copy.kind)) return this.restores.sign(copy);
    const { organizationId, actionId, firstPart: first, count, validForSeconds } = copy;
    const upload = await this.transaction.runTenant(organizationId, async () => {
      const backup = await this.store.byAction(actionId);
      if (!backup?.uploadId || !backup.targetId || backup.cancelledAt) return undefined;
      const location = await this.targets.find(organizationId, backup.targetId);
      const credentials = await this.targets.credentials(organizationId, backup.targetId);
      if (!location || !credentials) return undefined;
      return { id: backup.uploadId, place: { location, credentials, key: backup.objectKey } };
    });
    if (!upload) return null;
    return this.storage.sign(upload.place, upload.id, { first, count }, validForSeconds);
  }
}
