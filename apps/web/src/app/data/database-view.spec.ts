import { FR } from '../ui/fr';

import {
  configLines,
  connectionUrl,
  databaseState,
  databaseWarning,
  engineOf,
  failureParts,
  linkedApplications,
} from './database-view';
import { DATABASE } from './database-view.spec-helpers';

describe('what a database can do in each state (ADR 0038)', () => {
  const actions = (state: string) => databaseState({ ...DATABASE, state }).actions;

  it('offers what the control plane accepts, and nothing while an operation is under way', () => {
    expect(actions('running')).toEqual(['restart', 'stop']);
    expect(actions('stopped')).toEqual(['start']);
    expect(actions('failed')).toEqual(['start', 'stop']);
    for (const state of [
      'creating',
      'starting',
      'restarting',
      'stopping',
      'updating',
      'rotating',
    ]) {
      expect(actions(state)).toEqual([]);
      const { underway, label } = databaseState({ ...DATABASE, state });
      expect(underway).toBe(true);
      expect(FR[label], label).toBeTruthy();
    }
  });

  it('shows the name of a state it does not know, with nothing to press', () => {
    for (const state of ['hibernating', 'constructor'])
      expect(databaseState({ ...DATABASE, state })).toMatchObject({
        label: state,
        underway: false,
        actions: [],
      });
  });

  it('says that a container stopped since, and not one seen before the last operation ended', () => {
    const seen = (state: string | null, observedAt: string | null) =>
      databaseState({ ...DATABASE, container: { ...DATABASE.container, state, observedAt } }).label;
    expect(seen('running', '2026-12-19T10:05:00.000Z')).toBe('live');
    expect(seen('exited', '2026-12-19T10:05:00.000Z')).toBe('not running');
    expect(seen('exited', '2026-12-19T09:59:00.000Z')).toBe('live');
    expect(seen(null, null)).toBe('live');
  });
});

describe('how applications reach a database', () => {
  it('writes its address without its password, which no route gives', () => {
    expect(connectionUrl(DATABASE)).toBe(
      'postgresql://app:•••@pg-factures.production.lumen.internal:5432/app',
    );
    expect(configLines(DATABASE)).toBe('databases:\n  - ref: pg-factures\n    env: DATABASE_URL\n');
  });

  it('finds the applications whose configuration refers to it, with their variables', () => {
    const application = (name: string, databases: unknown) => ({
      id: name,
      name,
      config: { version: 1, name, databases },
    });
    expect(
      linkedApplications('pg-factures', [
        application('api', [
          { ref: 'pg-factures', env: 'DATABASE_URL' },
          { ref: 'other', env: 'OTHER_URL' },
          { ref: 'pg-factures', env: 'READ_URL' },
        ]),
        application('web', [{ ref: 'other', env: 'DATABASE_URL' }]),
        application('static', undefined),
      ]),
    ).toEqual([{ id: 'api', name: 'api', variables: ['DATABASE_URL', 'READ_URL'] }]);
  });

  it('names the engine and its version, also one this page does not know', () => {
    expect(engineOf(DATABASE)).toMatchObject({ title: 'PostgreSQL 18', logo: 'postgresql' });
    expect(engineOf({ engine: 'cockroach', major: '2' })).toMatchObject({
      title: 'cockroach 2',
      logo: null,
    });
  });
});

describe('what went wrong', () => {
  it('splits a failure into what was asked and why, each with its French', () => {
    for (const [failure, parts] of [
      [
        'The container was not started: no space left on the server.',
        ['The container was not started', 'no space left on the server'],
      ],
      [
        "The server did not pull the engine's image: the server did not answer in time. Check that it is connected, then try again.",
        [
          "The server did not pull the engine's image",
          'the server did not answer in time. Check that it is connected, then try again',
        ],
      ],
      ["The database's login was not set.", ["The database's login was not set"]],
    ] as const) {
      expect(failureParts(failure)).toEqual(parts);
      for (const part of parts) expect(FR[part], part).toBeTruthy();
    }
    // A sentence of its own stays whole.
    const whole =
      'The container was not created: another container already has its name on the server.';
    expect(failureParts(whole)).toEqual([whole]);
    expect(FR[whole]).toBeTruthy();
  });

  it('warns about a volume from 80 % of its size, in words a person can act on', () => {
    expect(databaseWarning(DATABASE)).toBeNull();
    const volume = { ...DATABASE.volume, usedBytes: 8.6 * 2 ** 30, usage: 'high' as const };
    expect(databaseWarning({ ...DATABASE, volume })).toMatchObject({
      values: { percent: 86, used: { bytes: 8.6 * 2 ** 30 }, size: { bytes: 10 * 2 ** 30 } },
    });
    const over = { ...DATABASE.volume, usedBytes: 10.5 * 2 ** 30, usage: 'over' as const };
    expect(databaseWarning({ ...DATABASE, volume: over })).toMatchObject({
      t: expect.stringContaining('{server} takes nothing new') as string,
      values: {
        extra: { bytes: 512 * 2 ** 20 },
        size: { bytes: 10 * 2 ** 30 },
        server: 'srv-par-1',
      },
    });
  });
});
