import { FR } from '../ui/fr';

import { controlPlaneView, SLOW_MS, upgradeRefusal } from './control-plane-view';
import type { ControlPlane, ControlPlaneUpgrade } from './fleet-api';

const NODE = '0190f5a8-7b1c-7e2d-8f3a-00000000000a';
const ASKED = '2026-12-20T12:00:00Z';
const NOW = Date.parse('2026-12-20T12:01:00Z');
type Machine = NonNullable<ControlPlane['machine']>;

const upgrade = (changes: Partial<ControlPlaneUpgrade> = {}): ControlPlaneUpgrade => ({
  id: '0190f5a8-7b1c-7e2d-8f3a-0000000000f1',
  version: '0.2.0',
  state: 'running',
  reason: null,
  requestedAt: ASKED,
  endedAt: null,
  ...changes,
});
const overview = (machine: Partial<Machine> = {}, version = '0.1.0'): ControlPlane => ({
  version,
  machine: {
    nodeId: NODE,
    name: 'panel',
    release: { version: '0.2.0', notesUrl: 'https://github.com/x' },
    releasesRead: true,
    obstacle: null,
    upgrade: null,
    ...machine,
  },
});
const ended = (state: ControlPlaneUpgrade['state'], reason: ControlPlaneUpgrade['reason'] = null) =>
  overview({ upgrade: upgrade({ state, reason, endedAt: '2026-12-20T12:05:00Z' }) });
const view = (of: ControlPlane | null, closed = false, now = NOW) =>
  controlPlaneView(of, NODE, closed, now);
const end = (of: ControlPlane) => {
  const shown = view(of);
  return shown.kind === 'idle' ? shown.end : undefined;
};

describe('controlPlaneView', () => {
  it('says nothing before it is read, and nothing where the control plane does not run', () => {
    expect(view(null)).toEqual({ kind: 'hidden' });
    expect(view({ version: '0.1.0', machine: null })).toEqual({ kind: 'hidden' });
    expect(controlPlaneView(overview(), NODE.replace(/a$/, 'b'), false, NOW)).toEqual({
      kind: 'hidden',
    });
  });

  it('offers the newer release, or says why not', () => {
    expect(view(overview())).toMatchObject({
      kind: 'idle',
      running: '0.1.0',
      development: false,
      release: { version: '0.2.0' },
      obstacle: null,
      upgradedAt: null,
      end: null,
    });
    expect(view(overview({ release: null }, 'dev'))).toMatchObject({ development: true });
    for (const obstacle of ['agent_outdated', 'not_connected'] as const) {
      const shown = view(overview({ obstacle }));
      expect(shown.kind === 'idle' && FR[shown.obstacle ?? ''], obstacle).toBeTruthy();
    }
  });

  it('is upgrading while the server works, and while the interface is closed', () => {
    const running = overview({ upgrade: upgrade() });
    expect(view(running)).toEqual({
      kind: 'upgrading',
      version: '0.2.0',
      closed: false,
      slow: false,
    });
    expect(view(running, true)).toMatchObject({ closed: true, slow: false });
    expect(view(running, true, Date.parse(ASKED) + SLOW_MS)).toMatchObject({ slow: true });
  });

  it('says when it went to the version that runs, and never of one that does not', () => {
    const succeeded = upgrade({ state: 'succeeded', endedAt: '2026-12-20T12:05:00Z' });
    expect(view(overview({ release: null, upgrade: succeeded }, '0.2.0'))).toMatchObject({
      upgradedAt: '2026-12-20T12:05:00Z',
      end: null,
    });
    // The database of before was restored since.
    expect(view(overview({ upgrade: succeeded }))).toMatchObject({ upgradedAt: null, end: null });
  });

  it('says how it went wrong, until another release is offered', () => {
    const back = ended('rolled_back', 'control_plane_migration_failed');
    expect(end(back)).toEqual({
      version: '0.2.0',
      title:
        'The upgrade to {version} did not work. Shipkeep went back to {running}, with everything it had.',
      why: 'The new version did not start, or could not change the database.',
      detail: null,
      run: 'journal',
    });
    const machine = back.machine as Machine;
    expect(end(overview({ ...machine, release: null }))).toMatchObject({ version: '0.2.0' });
    expect(
      end(overview({ ...machine, release: { version: '0.2.1', notesUrl: 'https://x' } })),
    ).toBeNull();
  });

  it('says what to run on the server when the upgrade has to be done or finished there', () => {
    expect(end(ended('refused', 'control_plane_by_hand'))?.run).toBe('byHand');
    expect(end(ended('refused', 'control_plane_files_changed'))?.run).toBe('byHand');
    expect(end(ended('refused', 'control_plane_no_room'))?.run).toBeNull();
    expect(end(ended('failed', 'control_plane_failed'))?.run).toBe('journal');
    expect(end(ended('unanswered'))).toMatchObject({ why: null, detail: null, run: 'journal' });
    // A reason without a sentence of its own keeps the agent's few words.
    expect(end(ended('unanswered', 'control_plane_answer'))).toMatchObject({
      why: null,
      detail: 'unknown answer of the server',
    });
  });

  it('has a sentence for every reason the service gives, and its French', () => {
    const ends = [
      ['refused', 'control_plane_by_hand'],
      ['refused', 'control_plane_elsewhere'],
      ['refused', 'control_plane_invalid_bundle'],
      ['refused', 'control_plane_not_running'],
      ['refused', 'control_plane_same_release'],
      ['refused', 'control_plane_files_changed'],
      ['refused', 'control_plane_pull_failed'],
      ['refused', 'control_plane_older_release'],
      ['refused', 'control_plane_no_room'],
      ['refused', 'control_plane_postgres_major'],
      ['refused', 'control_plane_other_files'],
      ['refused', 'upgrade_unverified'],
      ['refused', 'upgrade_unavailable'],
      ['refused', 'unsupported_action'],
      ['refused', 'deadline_exceeded'],
      ['refused', 'disk_full'],
      ['rolled_back', 'control_plane_copy_failed'],
      ['rolled_back', 'control_plane_migration_failed'],
      ['rolled_back', 'control_plane_check_failed'],
      ['rolled_back', 'control_plane_start_failed'],
      ['rolled_back', 'control_plane_interrupted'],
      ['failed', 'control_plane_failed'],
    ] as const;
    for (const [state, reason] of ends) {
      const shown = end(ended(state, reason));
      expect(FR[shown?.title ?? ''], reason).toBeTruthy();
      expect(FR[shown?.why ?? ''], reason).toBeTruthy();
    }
  });
});

describe('upgradeRefusal', () => {
  it('explains each refusal of the API in French too, and leaves the others to the page', () => {
    for (const code of [
      'control_plane_upgrade_running',
      'control_plane_upgrade_version_changed',
      'control_plane_upgrade_not_needed',
      'control_plane_release_unavailable',
      'control_plane_not_connected',
      'control_plane_agent_outdated',
    ])
      expect(FR[upgradeRefusal(code) ?? ''], code).toBeTruthy();
    expect(upgradeRefusal('confirmation_rejected')).toBeNull();
    expect(upgradeRefusal(undefined)).toBeNull();
  });
});
