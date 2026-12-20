import { FR } from '../ui/fr';

import { type Database } from './database-api';
import { BACKUP, DATABASE, RESTORE } from './database-view.spec-helpers';
import { formerServers, goesOn, isRestorable, isUnrestored, restoreNotice } from './restore-view';

const restore = (
  state: NonNullable<Database['restore']>['state'],
  inPlace = false,
): NonNullable<Database['restore']> => ({
  ...RESTORE,
  state,
  inPlace,
  failure: state === 'failed' ? 'The backup was not restored.' : null,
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

  it('says where a restore in place stands, and what it left undone', () => {
    const failure = 'The backup was not restored: the archive is not in the bucket.';
    const of = (
      over: Partial<NonNullable<Database['restore']>>,
      state: Database['state'] = 'running',
    ) => restoreNotice({ ...DATABASE, state, restore: { ...RESTORE, inPlace: true, ...over } });
    for (const state of ['restoring', 'switching', 'redeploying'] as const) {
      const notice = of({ state }, state === 'switching' ? 'switching' : 'running');
      expect(notice && FR[notice.t], state).toBeTruthy();
      expect(notice?.warns).toBeUndefined();
    }
    expect(of({ state: 'failed', failure })).toMatchObject({ warns: true, failure });
    // Its own failure says both reasons then.
    expect(of({ state: 'failed', failure }, 'failed')).toBeNull();
    expect(of({ state: 'succeeded' })).toBeNull();
    const reasons = [
      'deployment_failed',
      'maintenance',
      'quota',
      'volumes',
      'room',
      'server_away',
      'other',
    ] as const;
    const applications = reasons.map((reason) => ({
      id: reason,
      name: `app-${reason}`,
      reason,
      message: 'secret words',
    }));
    const left = of({ state: 'incomplete', applications });
    expect(left?.applications).toHaveLength(7);
    for (const { why } of left?.applications ?? []) {
      expect(why).not.toContain('secret');
      expect(FR[why], why).toBeTruthy();
    }
    expect(left?.applications?.at(6)?.why).toBe('it could not be deployed again');
    for (const text of [left?.t, of({ state: 'failed', failure })?.t])
      expect(FR[text ?? ''], text).toBeTruthy();
  });

  it('warns of a server that may still run what was replaced', () => {
    expect(formerServers(DATABASE)).toBeNull();
    const warning = formerServers({ formerServers: [{ id: 's1', name: 'srv-par-1' }] });
    expect(warning?.values).toEqual({ servers: 'srv-par-1' });
    expect(FR[warning?.t ?? '']).toBeTruthy();
  });

  it('is followed while it or a backup goes on', () => {
    expect(goesOn(DATABASE)).toBe(false);
    expect(goesOn({ ...DATABASE, backup: { ...DATABASE.backup, underway: true } })).toBe(true);
    expect(goesOn({ ...DATABASE, restore: RESTORE })).toBe(true);
    const endedAt = '2026-12-19T11:00:00.000Z';
    expect(goesOn({ ...DATABASE, restore: { ...RESTORE, state: 'succeeded', endedAt } })).toBe(
      false,
    );
  });
});
