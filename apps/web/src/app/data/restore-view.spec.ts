import { FR } from '../ui/fr';

import { type Database } from './database-api';
import { BACKUP, DATABASE } from './database-view.spec-helpers';
import { isRestorable, isUnrestored, restoreNotice } from './restore-view';

const restore = (state: string, inPlace = false): NonNullable<Database['restore']> => ({
  backupId: BACKUP.id,
  inPlace,
  state: state as 'failed',
  failure: state === 'failed' ? 'The backup was not restored.' : null,
  createdAt: '2026-12-19T10:00:00.000Z',
  endedAt: null,
});

describe('restoring a backup (ADR 0038, section 7)', () => {
  it('needs a backup that succeeded, in a storage Shipkeep still has', () => {
    expect(isRestorable(BACKUP)).toBe(true);
    expect(isRestorable({ ...BACKUP, state: 'failed' })).toBe(false);
    expect(isRestorable({ ...BACKUP, state: 'completing' })).toBe(false);
    const { destination } = BACKUP;
    expect(isRestorable({ ...BACKUP, destination: { ...destination, targetId: null } })).toBe(
      false,
    );
  });

  it('says what a new database waits for until it holds its backup', () => {
    const of = (state: string, of: Database['restore']) =>
      ({ ...DATABASE, state: state as 'running', restore: of }) as const;
    const filling = of('restoring', restore('restoring'));
    const stopped = of('stopped', restore('failed'));
    for (const database of [filling, stopped]) {
      const notice = restoreNotice(database);
      expect(notice && FR[notice.t]).toBeTruthy();
    }
    expect(isUnrestored(of('failed', restore('failed')))).toBe(true);
    expect(isUnrestored(stopped)).toBe(true);
    // It holds its backup, or held other data before: starting it restores nothing.
    for (const database of [
      DATABASE,
      of('stopped', restore('succeeded')),
      of('failed', restore('failed', true)),
    ]) {
      expect(isUnrestored(database)).toBe(false);
      expect(restoreNotice(database)).toBeNull();
    }
  });
});
