import { DEFAULT_VOLUME } from '../delivery/volume-view.spec-helpers';
import { type EnvironmentVolume } from '../delivery/delivery-api';
import { FR } from '../ui/fr';

import { LEVELS } from './backup-view';
import {
  backupCell,
  failureOfRestore,
  isNews,
  lastRestore,
  restoreRequest,
  volumeRefusalOf,
} from './volume-backup-view';
import { RESTORED_VOLUME } from './volume-backup-view.spec-helpers';

const NOW = Date.parse('2026-12-19T12:00:00Z');
const hours = (n: number) => new Date(NOW - n * 3_600_000).toISOString();
const none = { lastSucceededAt: null, underway: false, level: 'never', schedule: null } as const;
const schedule = {
  cron: '0 2 * * *',
  keep: 14,
  retention: 'shipkeep',
  nextRunAt: hours(-14),
  skipped: null,
} as const;
const volume = (backup: EnvironmentVolume['backup']): EnvironmentVolume => ({
  ...DEFAULT_VOLUME,
  application: { id: 'a1', name: 'web' },
  database: null,
  project: { id: 'p1', name: 'Lumen' },
  environment: { id: 'e1', name: 'production' },
  restore: null,
  backup,
});
const declared = { name: 'uploads', path: '/srv/uploads', size: '5Gi' };
const planned = { ...declared, backup: { schedule: '0 2 * * *' } };

describe('the backups of a volume in the list of an application (ADR 0038, section 6)', () => {
  it('says when they are made and how old the last one is, in the color of its level', () => {
    const { plan, last } = backupCell(
      planned,
      volume({ ...none, level: 'current', lastSucceededAt: hours(8), schedule }),
      NOW,
    );
    expect(plan).toEqual({
      t: 'every day at {time} UTC',
      values: { time: '02:00' },
      color: LEVELS.get('current'),
    });
    expect(last).toMatchObject({ t: '{n} h ago', values: { n: 8 } });
    const late = backupCell(
      planned,
      volume({ ...none, level: 'late', lastSucceededAt: hours(80), schedule }),
      NOW,
    );
    expect(late.plan.color).toBe(LEVELS.get('late'));
  });

  it('tells a schedule that waits for a deployment from a volume nobody backs up', () => {
    for (const [row, stored, text] of [
      [planned, volume(none), 'from the next deployment on'],
      [planned, undefined, 'from the next deployment on'],
      [declared, volume(none), 'no backup'],
      [declared, undefined, 'no backup'],
    ] as const) {
      const { plan, last } = backupCell(row, stored, NOW);
      expect(plan).toEqual({ t: text, dim: true });
      expect(last).toBeNull();
      expect(FR[text], text).toBeTruthy();
    }
    // Made by hand: its age counts, whatever the file says.
    expect(
      backupCell(
        declared,
        volume({ ...none, level: 'unscheduled', lastSucceededAt: hours(3) }),
        NOW,
      ),
    ).toMatchObject({ plan: { t: 'no schedule' }, last: { values: { n: 3 } } });
  });
});

describe('restoring the volumes of an application (ADR 0038, section 7)', () => {
  it('asks for those chosen, and for every one on another server', () => {
    const chosen = new Map([
      ['uploads', 'b1'],
      ['cache', ''],
    ]);
    expect(restoreRequest(chosen, '')).toEqual({
      request: { volumes: [{ name: 'uploads', backupId: 'b1' }] },
      missing: [],
    });
    expect(restoreRequest(chosen, 's2')).toEqual({ request: null, missing: ['cache'] });
    expect(restoreRequest(new Map([['uploads', 'b1']]), 's2')).toEqual({
      request: { volumes: [{ name: 'uploads', backupId: 'b1' }], serverId: 's2' },
      missing: [],
    });
    expect(restoreRequest(new Map([['uploads', '']]), '')).toEqual({ request: null, missing: [] });
  });

  it('follows the last one, its volumes together, and says why it changed nothing', () => {
    const of = (over: Partial<typeof RESTORED_VOLUME>) => ({ ...RESTORED_VOLUME, ...over });
    expect(lastRestore([])).toBeNull();
    const going = lastRestore([
      of({ id: 'r2', volumeName: 'uploads', state: 'restoring', endedAt: null }),
      of({ id: 'r1', volumeName: 'cache', state: 'restoring', endedAt: null }),
      of({ id: 'r0', deploymentId: 'd0' }),
    ]);
    expect(going).toMatchObject({
      volumes: ['uploads', 'cache'],
      deploymentId: RESTORED_VOLUME.deploymentId,
      stage: 'restoring',
      failure: null,
    });
    for (const failure of [
      'The deployment that brought the data back was cancelled. The application runs on the data it had.',
      'The deployment that brought the data back failed, and says why. The application runs on the data it had.',
    ]) {
      expect(lastRestore([of({ state: 'failed', failure })])).toMatchObject({
        stage: 'failed',
        failure,
      });
      expect(FR[failureOfRestore(failure)], failure).toBeTruthy();
    }
    const failed = lastRestore([of({ state: 'failed', endedAt: '2026-12-19T10:20:00.000Z' })]);
    const days = (n: number) => Date.parse('2026-12-19T10:20:00.000Z') + n * 24 * 3_600_000;
    expect(failed && [isNews(failed, days(6)), isNews(failed, days(8))]).toEqual([true, false]);
    expect(going && isNews(going, days(30))).toBe(true);
    // Words this version does not know are not shown as they are.
    expect(failureOfRestore('<b>odd</b>')).not.toContain('odd');
  });

  it('gives every refusal in words, in French too', () => {
    for (const code of [
      'application_deploying',
      'application_in_maintenance',
      'application_never_deployed',
      'backup_not_succeeded',
      'backup_running',
      'backup_target_missing',
      'backup_target_removed',
      'deployment_in_progress',
      'restore_needs_deploy',
      'restore_needs_server',
      'server_unreachable',
      'volume_not_in_release',
      'volume_not_ready',
      'volume_server_removed',
      'volumes_left_behind',
      'agent_upgrade_required',
    ]) {
      const text = volumeRefusalOf(code);
      expect(text && FR[text], code).toBeTruthy();
      expect(text, code).not.toContain('database');
    }
    expect(volumeRefusalOf('odd')).toBeNull();
  });
});
