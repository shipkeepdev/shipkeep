import { FR } from '../ui/fr';

import {
  configLines,
  connectionUrl,
  databaseState,
  databaseWarning,
  engineOf,
  failureParts,
  failureSentences,
  linkedApplications,
  newerVersion,
  refusalOf,
  rotationView,
} from './database-view';
import { DATABASE } from './database-view.spec-helpers';

describe('what a database can do in each state (ADR 0038)', () => {
  const actions = (state: string) => databaseState({ ...DATABASE, state }).actions;

  it('has a pulse that beats only while it runs', () => {
    const pulse = (state: string, more = {}) =>
      databaseState({ ...DATABASE, state, ...more }).pulse;
    expect(pulse('running')).toBe('beats');
    expect(pulse('stopped')).toBe('flat');
    expect(pulse('failed')).toBe('flat');
    expect(pulse('restarting')).toBe('faint');
    // Its container stopped by itself after the last operation.
    const container = { state: 'exited', observedAt: '2100-01-01T00:00:00Z' };
    expect(pulse('running', { container })).toBe('flat');
  });

  it('offers what the control plane accepts, and nothing while an operation is under way', () => {
    expect(actions('running')).toEqual([
      'restart',
      'stop',
      'update',
      'resize',
      'rotate',
      'delete',
      'backup',
    ]);
    expect(actions('stopped')).toEqual(['start', 'resize', 'delete']);
    expect(actions('failed')).toEqual(['start', 'stop', 'resize', 'delete']);
    for (const state of [
      'creating',
      'starting',
      'restarting',
      'stopping',
      'updating',
      'resizing',
      'rotating',
      'restoring',
      'switching',
      'deleting',
    ]) {
      expect(actions(state)).toEqual([]);
      const { underway, label } = databaseState({ ...DATABASE, state });
      expect(underway).toBe(true);
      expect(FR[label], label).toBeTruthy();
    }
  });

  it('asks nothing of one that goes on while a backup is restored beside it', () => {
    const of = (state: 'restoring' | 'switching' | 'redeploying', inPlace = true) =>
      databaseState({ ...DATABASE, restore: { state, inPlace } });
    for (const state of ['restoring', 'switching'] as const)
      expect(of(state)).toMatchObject({ label: 'live', underway: true, actions: [] });
    // The restored data serves: its applications follow meanwhile.
    expect(of('redeploying')).toMatchObject({ underway: false });
    expect(of('redeploying').actions).toContain('backup');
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
    // Redis numbers its databases.
    expect(connectionUrl({ ...DATABASE, engine: 'redis', port: 6379 })).toBe(
      'redis://app:•••@pg-factures.production.lumen.internal:6379/0',
    );
    // Its drivers would look for the set at an address that it has inside its container alone.
    expect(connectionUrl({ ...DATABASE, engine: 'mongodb', port: 27017 })).toBe(
      'mongodb://app:•••@pg-factures.production.lumen.internal:27017/app?directConnection=true',
    );
    expect(configLines(DATABASE)).toBe('databases:\n  - ref: pg-factures\n    env: DATABASE_URL\n');
    // An application often has one beside its database: each gets its own variable.
    expect(configLines({ engine: 'redis', name: 'sessions' })).toBe(
      'databases:\n  - ref: sessions\n    env: REDIS_URL\n',
    );
    expect(configLines({ engine: 'mongodb', name: 'catalogue' })).toContain('env: MONGODB_URI');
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
      ...[
        'the database does not accept connections',
        'a backup or a restore of it is running',
        'the agent stopped during the backup or the restore',
        'the storage refused the backup',
        'the storage does not answer',
        "the storage's certificate is not trusted by the server",
        'the storage is not at an address this server may reach',
        "the control plane gave no address for the backup's parts",
        "the control plane refused the backup's parts, or signed other ones",
        "the database's restore failed",
        "the backup holds what only the engine's administrator may create",
        'the database already holds something',
        'the archive is not in the bucket',
        "the archive in the bucket is not this backup's",
        'the archive is cut short, or was changed',
        'no space left on the server',
      ].map(
        (reason) =>
          [
            `The backup was not restored: ${reason}.`,
            ['The backup was not restored', reason],
          ] as const,
      ),
    ] as const) {
      expect(failureParts(failure)).toEqual(parts);
      for (const part of parts) expect(FR[part], part).toBeTruthy();
    }
    expect(FR['The newer version did not accept connections within 10 minutes.']).toBeTruthy();
    // A sentence of its own stays whole.
    const whole =
      'The container was not created: another container already has its name on the server.';
    expect(failureParts(whole)).toEqual([whole]);
    expect(FR[whole]).toBeTruthy();
  });

  it('says in French why a restore was refused, or stopped with its server', () => {
    for (const code of [
      'backup_not_succeeded',
      'backup_target_removed',
      'backup_target_unreadable',
      'backup_major_newer',
      'backup_major_differs',
      'backup_restoring',
      'database_unrestored',
      'database_restoring',
    ]) {
      const text = refusalOf(code);
      expect(text && FR[text], code).toBeTruthy();
    }
    const lost =
      'The server stopped answering while it restored the backup. Try again once it is back: the restore begins again, in another volume.';
    expect(failureSentences(lost)).toEqual({ sentences: [[lost]], kept: true });
    expect(FR[lost]).toBeTruthy();
  });

  it('reads a failed deletion and an update that did not come back, sentence by sentence', () => {
    for (const [failure, sentences, kept] of [
      [
        'The data is still there. Its volume was not deleted: a container on the server still uses the volume. Delete the database again, or start it.',
        [
          ['The data is still there'],
          ['Its volume was not deleted', 'a container on the server still uses the volume'],
          ['Delete the database again, or start it'],
        ],
        false,
      ],
      [
        'The data may still be there. Its volume was not deleted. Delete the database again, or start it.',
        [
          ['The data may still be there'],
          ['Its volume was not deleted'],
          ['Delete the database again, or start it'],
        ],
        false,
      ],
      [
        'The container was not started: no space left on the server. The previous version did not come back either: The container was not started.',
        [
          ['The container was not started', 'no space left on the server'],
          ['The previous version did not come back either', 'The container was not started'],
        ],
        true,
      ],
      [
        'The restored database did not accept connections within 10 minutes. The database as it was did not come back either: The container was not started.',
        [
          ['The restored database did not accept connections within 10 minutes.'],
          ['The database as it was did not come back either', 'The container was not started'],
        ],
        true,
      ],
      [
        'With its new limits, the database did not accept connections within 10 minutes. The database did not come back with its previous limits either: The container was not started.',
        [
          ['With its new limits, the database did not accept connections within 10 minutes.'],
          [
            'The database did not come back with its previous limits either',
            'The container was not started',
          ],
        ],
        true,
      ],
      [
        'The container was not started: no space left on the server.',
        [['The container was not started', 'no space left on the server']],
        true,
      ],
    ] as const) {
      expect(failureSentences(failure)).toEqual({ sentences, kept });
      for (const part of sentences.flat()) expect(FR[part], part).toBeTruthy();
    }
    // Sentences of their own, after which nobody says that the data is kept.
    for (const whole of [
      'The server did not say in time whether the data is gone. Check that it is connected, then delete the database again.',
      'The data is still there. The five minutes of the confirmation passed before the volume could be deleted. Delete the database again, with a new confirmation, or start it.',
      'The server no longer has the volume of this database: its disk was replaced, or the volume was removed there. Nothing was started, since the database would start empty. Restore the disk of that server, then start it again.',
    ]) {
      expect(failureSentences(whole)).toEqual({ sentences: [[whole]], kept: false });
      expect(FR[whole], whole).toBeTruthy();
    }
  });

  it('says what is left of a change of password, and what to do about it', () => {
    const applications = [
      { name: 'web', reason: 'deployment_failed' },
      { name: 'api', reason: 'maintenance' },
      // Of a later release.
      { name: 'jobs', reason: 'hibernating' },
    ];
    const left = rotationView({ code: 'applications_left', applications, detail: null });
    expect(left).toMatchObject({
      next: 'finish',
      applications: [
        { name: 'web', why: 'its deployment failed' },
        { name: 'api', why: 'it is in maintenance' },
        { name: 'jobs', why: 'it could not be deployed again' },
      ],
    });
    for (const [code, next] of [
      ['applications_cut', null],
      ['password_not_set', 'retry'],
      ['password_unknown', 'retry'],
      ['old_password_kept', 'finish'],
    ] as const) {
      const view = rotationView({
        code,
        applications: [],
        detail: "The database's login was not set.",
      });
      expect(view?.next, code).toBe(next);
      expect(FR[view?.text ?? ''], code).toBeTruthy();
    }
    for (const { why } of left?.applications ?? []) expect(FR[why], why).toBeTruthy();
    // One this page does not know: the sentence of the control plane is shown instead.
    expect(rotationView({ code: 'moved', applications: [], detail: null })).toBeNull();
  });

  it('tells a newer version from the same one built again', () => {
    const image = `postgres:18.7-trixie@sha256:${'e'.repeat(64)}`;
    const update = { version: '18.7', image };
    expect(newerVersion(DATABASE)).toBeNull();
    expect(
      newerVersion({ ...DATABASE, image: image.replace('18.7', '18.6'), update }),
    ).toMatchObject({ values: { version: 'PostgreSQL 18.7', current: '18.6' } });
    const again = newerVersion({ ...DATABASE, update });
    expect(again?.values).toEqual({ version: 'PostgreSQL 18.7' });
    for (const { t } of [again].flatMap((one) => one ?? [])) expect(FR[t]).toBeTruthy();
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
