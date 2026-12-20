import { BACKUP } from './database-view.spec-helpers';
import { type VolumeBackup, type VolumeRestore } from './volume-api';

/** A restore of a volume that ended well, as the API answers it. */
export const RESTORED_VOLUME: VolumeRestore = {
  id: '0190f5a8-7b1c-7e2d-8f3a-0000000000c1',
  backupId: '0190f5a8-7b1c-7e2d-8f3a-0000000000e7',
  volumeName: 'uploads',
  volumeId: '0190f5a8-7b1c-7e2d-8f3a-0000000000c2',
  state: 'succeeded',
  failure: null,
  deploymentId: '0190f5a8-7b1c-7e2d-8f3a-0000000000c3',
  createdAt: '2026-12-19T10:00:00.000Z',
  endedAt: '2026-12-19T10:20:00.000Z',
};

/** A backup of a volume, as the API answers it. */
export const VOLUME_BACKUP: VolumeBackup = {
  ...BACKUP,
  id: '0190f5a8-7b1c-7e2d-8f3a-0000000000e7',
  subject: 'volume',
  databaseId: null,
  databaseName: null,
  engine: null,
  major: null,
  memoryBytes: null,
  applicationId: '0190f5a8-7b1c-7e2d-8f3a-0000000000a1',
  applicationName: 'web',
  volumeId: '0190f5a8-7b1c-7e2d-8f3a-0000000000d1',
  volumeName: 'uploads',
  pause: false,
};
