import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { ACTION_REASONS, type AgentActionState, reasonText } from './agent-action';
import { parseReleaseVersion, type ReleaseVersion } from './agent-upgrade';
import {
  CONTROL_PLANE_UPGRADE_MS,
  controlPlaneBundle,
  controlPlaneUpgrade,
  type ControlPlaneUpgradeAction,
  controlPlaneUpgradeKey,
  offeredRelease,
  releaseNotes,
  runsControlPlane,
  upgradesControlPlane,
} from './control-plane-upgrade';

const NOW = new Date('2026-12-20T12:00:00Z');
const ID = '0190f5a8-7b1c-7e2d-8f3a-0123456789ab';

function version(text: string): ReleaseVersion {
  const parsed = parseReleaseVersion(text);
  if (!parsed) throw new Error(text);
  return parsed;
}
const release = (text: string, prerelease = text.includes('-')) => ({
  version: version(text),
  prerelease,
});

describe('the machine of the control plane', () => {
  it('is the one whose agent says so, with applications beside it or alone', () => {
    expect(runsControlPlane({ role: 'control-plane' })).toBe(true);
    expect(runsControlPlane({ role: 'control-plane-only' })).toBe(true);
    for (const role of ['server', 'control-plane-2', 'CONTROL-PLANE', '', 1])
      expect(runsControlPlane({ role }), String(role)).toBe(false);
    expect(runsControlPlane({})).toBe(false);
  });

  it('takes an upgrade from an agent released after 0.1.0-beta.3 only', () => {
    for (const agent of ['0.1.0-beta.4', '0.1.0-rc.1', '0.1.0', '0.2.0-alpha.1', 'dev'])
      expect(upgradesControlPlane(agent), agent).toBe(true);
    for (const agent of ['0.1.0-beta.3', '0.1.0-alpha.8', '0.0.9', '', 'latest', 7, undefined])
      expect(upgradesControlPlane(agent), String(agent)).toBe(false);
  });
});

describe('the release offered', () => {
  it('is the newest after the one that runs, whatever the order of the list', () => {
    const releases = ['0.2.0', '0.10.0', '0.9.1', '0.1.0'].map((text) => release(text));
    expect(offeredRelease(version('0.1.0'), releases)?.text).toBe('0.10.0');
    expect(offeredRelease(version('0.10.0'), releases)).toBeNull();
    expect(offeredRelease(version('0.11.0'), releases)).toBeNull();
    expect(offeredRelease(version('0.1.0'), [])).toBeNull();
  });

  it('is a prerelease only for who runs one', () => {
    const releases = [release('0.1.0'), release('0.2.0-beta.1'), release('0.1.0-beta.9')];
    expect(offeredRelease(version('0.1.0'), releases)).toBeNull();
    expect(offeredRelease(version('0.1.0-beta.4'), releases)?.text).toBe('0.2.0-beta.1');
    // One that GitHub marks as a prerelease is held back, whatever its version.
    expect(offeredRelease(version('0.1.0'), [release('0.2.0', true)])).toBeNull();
  });

  it('names its bundle and its notes itself', () => {
    expect(controlPlaneBundle(version('0.2.0-rc.1'))).toBe(
      'shipkeep-control-plane_0.2.0-rc.1.tar.gz',
    );
    expect(releaseNotes(version('0.2.0'))).toBe(
      'https://github.com/shipkeepdev/shipkeep/releases/tag/v0.2.0',
    );
  });
});

describe('the upgrade asked last', () => {
  const RUNS = version('0.1.0-beta.4');
  const asked = (changes: Partial<ControlPlaneUpgradeAction> = {}): ControlPlaneUpgradeAction => ({
    id: ID,
    idempotencyKey: controlPlaneUpgradeKey(version('0.1.0'), ID),
    state: 'running',
    error: null,
    deadline: new Date(NOW.getTime() + 60_000),
    createdAt: new Date(NOW.getTime() - 60_000),
    completedAt: null,
    ...changes,
  });
  const ended = (state: AgentActionState, error: string | null = null) =>
    asked({ state, error, completedAt: NOW });

  it('is under way until its machine says how it ended', () => {
    for (const state of ['queued', 'pending', 'running', 'compensating'] as const)
      expect(controlPlaneUpgrade(RUNS, asked({ state }), NOW), state).toEqual({
        id: ID,
        version: '0.1.0',
        state: 'running',
        reason: null,
        requestedAt: new Date(NOW.getTime() - 60_000),
        endedAt: null,
      });
  });

  it('went back when the machine said so, and nothing was changed when it refused', () => {
    const ends = {
      control_plane_migration_failed: 'rolled_back',
      control_plane_check_failed: 'rolled_back',
      control_plane_start_failed: 'rolled_back',
      control_plane_copy_failed: 'rolled_back',
      control_plane_interrupted: 'rolled_back',
      control_plane_failed: 'failed',
      control_plane_by_hand: 'refused',
      control_plane_no_room: 'refused',
      upgrade_unverified: 'refused',
      control_plane_answer: 'unanswered',
    } as const;
    for (const [reason, state] of Object.entries(ends)) {
      const error = reasonText(reason as keyof typeof ends);
      expect(controlPlaneUpgrade(RUNS, ended('compensated', error), NOW), reason).toMatchObject({
        state,
        reason,
        endedAt: NOW,
      });
    }
    // An agent that does not know the action refuses it before its journal.
    expect(
      controlPlaneUpgrade(RUNS, ended('failed', 'action not supported by this agent'), NOW),
    ).toMatchObject({ state: 'refused', reason: 'unsupported_action' });
  });

  it('knows how each reason of the upgrade service ends', () => {
    // A reason added without its end would read as a machine that never answered.
    for (const reason of ACTION_REASONS.filter((one) => one.startsWith('control_plane_')))
      if (reason !== 'control_plane_answer')
        expect(
          controlPlaneUpgrade(RUNS, ended('compensated', reasonText(reason)), NOW)?.state,
          reason,
        ).not.toBe('unanswered');
  });

  it('succeeded when its version runs, whatever the action says', () => {
    const now = version('0.1.0');
    // The agent was away: the action ended without it, or has not ended.
    for (const action of [
      ended('expired'),
      ended('compensated', 'action deadline exceeded'),
      ended('failed', 'action failed'),
      ended('succeeded'),
    ])
      expect(controlPlaneUpgrade(now, action, NOW), action.state).toMatchObject({
        state: 'succeeded',
        reason: null,
        endedAt: NOW,
      });
    expect(controlPlaneUpgrade(now, asked(), NOW)).toMatchObject({
      state: 'succeeded',
      endedAt: null,
    });
  });

  it('says nothing any more once a later version runs', () => {
    for (const action of [ended('compensated', 'action failed'), ended('succeeded'), asked()])
      expect(controlPlaneUpgrade(version('0.1.1'), action, NOW)).toBeNull();
  });

  it('is unanswered once its machine ran out of time, until it says something', () => {
    const deadline = new Date(NOW.getTime() - 1);
    expect(controlPlaneUpgrade(RUNS, asked({ deadline }), NOW)).toMatchObject({
      state: 'unanswered',
      endedAt: deadline,
    });
    expect(controlPlaneUpgrade(RUNS, ended('expired'), NOW)).toMatchObject({
      state: 'unanswered',
      reason: null,
    });
    // Undone past its deadline: the service may still be at work.
    expect(
      controlPlaneUpgrade(RUNS, ended('compensated', 'action deadline exceeded'), NOW),
    ).toMatchObject({ state: 'unanswered', reason: 'deadline_exceeded' });
    // Never begun.
    for (const state of ['expired', 'failed'] as const)
      expect(
        controlPlaneUpgrade(RUNS, ended(state, 'action deadline exceeded'), NOW),
      ).toMatchObject({ state: 'refused', reason: 'deadline_exceeded' });
    expect(controlPlaneUpgrade(RUNS, ended('cancelled'), NOW)).toMatchObject({ state: 'refused' });
  });

  it('repeats nothing of a text or a key it does not know', () => {
    expect(controlPlaneUpgrade(RUNS, ended('compensated', '<b>root:x:0:0</b>'), NOW)).toMatchObject(
      { state: 'unanswered', reason: 'unknown' },
    );
    for (const idempotencyKey of [
      'cp:latest:0190f5a8-7b1c-7e2d-8f3a-0123456789ab',
      'cp:0.1.0',
      `au:${ID}:${ID}`,
      `cp:0.1.0;rm:${ID}`,
      '',
    ])
      expect(controlPlaneUpgrade(RUNS, asked({ idempotencyKey }), NOW), idempotencyKey).toBeNull();
  });

  it('gives the machine longer than its service may take', () => {
    const script = readFileSync(
      resolve(__dirname, '../../../../../../deploy/control-plane/upgrade.sh'),
      'utf8',
    );
    const hours = Number(/TimeoutStartSec=(\d+)h/.exec(script)?.[1]);
    // The agent's own download comes first, 10 minutes at most.
    expect(CONTROL_PLANE_UPGRADE_MS).toBeGreaterThan((hours * 60 + 10) * 60_000);
  });
});
