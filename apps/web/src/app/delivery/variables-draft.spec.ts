import { type ShipkeepConfig } from '@shipkeep/config-schema';

import { type ListedApplication } from './delivery-api';
import {
  addedRow,
  applyRows,
  changesFile,
  type DraftRow,
  editedRow,
  holds,
  isChange,
  otherUsers,
  planOf,
  problemOf,
  problemsOf,
  readPasted,
  rebase,
  startsAs,
  storesValue,
  takePasted,
  type Variable,
  variablesOf,
} from './variables-draft';

const CONFIG: ShipkeepConfig = {
  version: 1,
  name: 'api',
  build: { type: 'image', image: 'example.com/api:1' },
  run: { port: 8080 },
  env: { LOG_LEVEL: 'info', PUBLIC_URL: 'https://api.example.com' },
  secrets: ['STRIPE_KEY', 'SMTP_PASSWORD'],
  databases: [{ ref: 'orders', env: 'DATABASE_URL' }],
};
const FACTS = { stored: new Set(['STRIPE_KEY', 'SHARED_KEY']), databases: ['orders', 'stock'] };
const VARIABLES = variablesOf(CONFIG);

function variable(name: string): Variable {
  const found = VARIABLES.find((one) => one.name === name);
  if (!found) throw new Error(`No ${name} in the configuration of the test.`);
  return found;
}
const change = (name: string, to: Partial<DraftRow>): DraftRow => ({
  ...editedRow(variable(name)),
  ...to,
});
const added = (name: string, value: string, to: Partial<DraftRow> = {}): DraftRow => ({
  ...addedRow(`new-${name}`, name, value),
  ...to,
});

describe('the variables of a configuration', () => {
  it('lists every source, the secrets first and without a value', () => {
    expect(VARIABLES).toEqual([
      { name: 'STRIPE_KEY', kind: 'secret', value: '' },
      { name: 'SMTP_PASSWORD', kind: 'secret', value: '' },
      { name: 'DATABASE_URL', kind: 'database', value: 'orders' },
      { name: 'LOG_LEVEL', kind: 'plain', value: 'info' },
      { name: 'PUBLIC_URL', kind: 'plain', value: 'https://api.example.com' },
    ]);
    expect(variablesOf({})).toEqual([]);
  });
});

describe('what a row changes', () => {
  it('is nothing while it is only open, or put back as it was', () => {
    expect(isChange(change('STRIPE_KEY', {}))).toBe(false);
    expect(isChange(change('LOG_LEVEL', { value: 'info' }))).toBe(false);
    expect(isChange(addedRow('new-1'))).toBe(false);
  });

  it('leaves the file alone for another value of a secret it names', () => {
    const row = change('STRIPE_KEY', { value: 'sk_test_fake_2' });
    expect([isChange(row), storesValue(row), changesFile(row)]).toEqual([true, true, false]);
  });

  it('changes the file for a new name, another source or a variable removed', () => {
    expect(changesFile(added('SENTRY_DSN', 'x'))).toBe(true);
    expect(changesFile(change('LOG_LEVEL', { kind: 'secret' }))).toBe(true);
    const removed = change('STRIPE_KEY', { removed: true, value: 'x' });
    expect([changesFile(removed), storesValue(removed)]).toEqual([true, false]);
  });
});

describe('the problems of a draft', () => {
  it.each(['', 'log level', '1ST', 'LOG-LEVEL', 'log_level', 'A=B', 'A\nB', '$(ID)'])(
    'refuses the name %j',
    (name) => {
      expect(problemOf(added(name, 'x'), new Set(), FACTS)?.at).toBe('name');
    },
  );

  it('refuses a name that is in the list already, and takes one that the draft removes', () => {
    const row = added('LOG_LEVEL', 'x');
    expect(problemsOf(VARIABLES, [row], FACTS).get(row.id)?.text).toBe(
      'This variable is in the list already.',
    );
    expect(problemsOf(VARIABLES, [change('LOG_LEVEL', { removed: true }), row], FACTS).size).toBe(
      0,
    );
  });

  it('wants a value for a secret, unless the environment has one under that name', () => {
    expect(problemOf(added('SENTRY_DSN', ''), new Set(), FACTS)?.text).toBe('Type its value.');
    expect(problemOf(added('SHARED_KEY', ''), new Set(), FACTS)).toBeNull();
    expect(problemOf(change('STRIPE_KEY', {}), new Set(), FACTS)?.text).toBe(
      'Type its new value, or cancel this change.',
    );
  });

  it('takes an empty plain value, and no row that is only open', () => {
    expect(problemOf(added('EMPTY', '', { kind: 'plain' }), new Set(), FACTS)).toBeNull();
    expect(problemsOf(VARIABLES, [change('LOG_LEVEL', {})], FACTS).size).toBe(0);
  });

  it('refuses an oversized value and a database that the environment does not have', () => {
    expect(problemOf(added('BIG', 'x'.repeat(65_537)), new Set(), FACTS)?.at).toBe('value');
    expect(
      problemOf(added('BIG', 'x'.repeat(32_769), { kind: 'plain' }), new Set(), FACTS)?.at,
    ).toBe('value');
    // The limits are in bytes, as the API and the file's schema count them.
    expect(problemOf(added('BIG', 'é'.repeat(32_769)), new Set(), FACTS)?.at).toBe('value');
    expect(problemOf(added('BIG', 'é'.repeat(32_768)), new Set(), FACTS)).toBeNull();
    expect(
      problemOf(added('BIG', 'é'.repeat(16_385), { kind: 'plain' }), new Set(), FACTS)?.at,
    ).toBe('value');
    expect(problemOf(added('DB', 'other', { kind: 'database' }), new Set(), FACTS)?.text).toBe(
      'Choose a database.',
    );
  });
});

describe('the file with the changes', () => {
  it('never holds the value of a secret', () => {
    const next = applyRows(CONFIG, [
      change('STRIPE_KEY', { value: 'sk_test_fake_2' }),
      added('SENTRY_DSN', 'https://fake@example.com/1'),
      change('LOG_LEVEL', { kind: 'secret', value: 'sk_test_fake_3' }),
    ]);
    expect(next.secrets).toEqual(['STRIPE_KEY', 'SMTP_PASSWORD', 'SENTRY_DSN', 'LOG_LEVEL']);
    expect(next.env).toEqual({ PUBLIC_URL: 'https://api.example.com' });
    expect(JSON.stringify(next)).not.toContain('fake');
  });

  it('keeps what nobody touched, and leaves the configuration it was given as it is', () => {
    const before = structuredClone(CONFIG);
    const next = applyRows(CONFIG, [change('DATABASE_URL', { value: 'stock' })]);
    expect(next).toEqual({ ...CONFIG, databases: [{ ref: 'stock', env: 'DATABASE_URL' }] });
    expect(CONFIG).toEqual(before);
  });

  it('drops a list that the last variable leaves', () => {
    const next = applyRows(CONFIG, [
      change('LOG_LEVEL', { removed: true }),
      change('PUBLIC_URL', { removed: true }),
      change('DATABASE_URL', { removed: true }),
    ]);
    expect(next).not.toHaveProperty('env');
    expect(next).not.toHaveProperty('databases');
  });

  it('takes a name again with another source, whatever the order of the rows', () => {
    const rows = [added('LOG_LEVEL', 'x'), change('LOG_LEVEL', { removed: true })];
    const next = applyRows(CONFIG, rows);
    expect(next.env).toEqual({ PUBLIC_URL: 'https://api.example.com' });
    expect(next.secrets).toContain('LOG_LEVEL');
  });
});

describe('a file that changed meanwhile', () => {
  it('keeps the draft when the variable is still the same', () => {
    const row = change('LOG_LEVEL', { value: 'debug' });
    const other = applyRows(CONFIG, [change('PUBLIC_URL', { value: 'https://example.com' })]);
    expect(rebase([row], other)).toEqual({ rows: [row], moved: [] });
  });

  it('names the variable that someone else changed to another end', () => {
    const theirs = applyRows(CONFIG, [change('LOG_LEVEL', { value: 'warn' })]);
    const { rows, moved } = rebase([change('LOG_LEVEL', { value: 'debug' })], theirs);
    expect(moved).toEqual(['LOG_LEVEL']);
    expect(rows[0]).toMatchObject({ value: 'debug', was: { value: 'warn' } });
    // Looked at again: the next attempt goes on.
    expect(rebase(rows, theirs).moved).toEqual([]);
  });

  it('asks nothing when they made the same change', () => {
    const theirs = applyRows(CONFIG, [change('LOG_LEVEL', { value: 'debug' })]);
    expect(rebase([change('LOG_LEVEL', { value: 'debug' })], theirs).moved).toEqual([]);
  });

  it('takes their value for a variable that is only open', () => {
    const theirs = applyRows(CONFIG, [
      change('LOG_LEVEL', { value: 'warn' }),
      change('PUBLIC_URL', { value: 'https://example.com' }),
    ]);
    const { rows, moved } = rebase(
      [change('LOG_LEVEL', { value: 'debug' }), change('PUBLIC_URL', {})],
      theirs,
    );
    expect(moved).toEqual(['LOG_LEVEL']);
    expect(rows.filter(isChange).map(({ name }) => name)).toEqual(['LOG_LEVEL']);
    expect(applyRows(theirs, rows).env?.['PUBLIC_URL']).toBe('https://example.com');
    const without = applyRows(CONFIG, [change('PUBLIC_URL', { removed: true })]);
    expect(rebase([change('PUBLIC_URL', {})], without)).toEqual({ rows: [], moved: [] });
    expect(rebase([change('PUBLIC_URL', { removed: true })], without)).toEqual({
      rows: [],
      moved: [],
    });
  });

  it('never writes in clear a variable that someone made a secret', () => {
    const theirs = applyRows(CONFIG, [change('LOG_LEVEL', { kind: 'secret', value: 'x' })]);
    const again = [
      change('LOG_LEVEL', { removed: true }),
      added('LOG_LEVEL', 'debug', { kind: 'plain' }),
    ];
    for (const mine of [[change('LOG_LEVEL', { value: 'debug' })], again]) {
      const { rows, moved } = rebase(mine, theirs);
      expect(moved).toEqual(['LOG_LEVEL']);
      expect(rows.filter(storesValue)).toMatchObject([{ name: 'LOG_LEVEL', value: 'debug' }]);
      expect(applyRows(theirs, rows).env).not.toHaveProperty('LOG_LEVEL');
      expect(applyRows(theirs, rows).secrets).toContain('LOG_LEVEL');
    }
  });

  it('keeps a variable that the draft removes and adds again', () => {
    const again = [change('STRIPE_KEY', { removed: true }), added('STRIPE_KEY', 'another')];
    const theirs = applyRows(CONFIG, [change('LOG_LEVEL', { value: 'warn' })]);
    const { rows, moved } = rebase([...again, change('LOG_LEVEL', { value: 'debug' })], theirs);
    expect(moved).toEqual(['LOG_LEVEL']);
    expect(applyRows(theirs, rows).secrets).toContain('STRIPE_KEY');
  });

  it('holds a name that the draft removes and adds again, as its last row says', () => {
    const rows = [
      change('LOG_LEVEL', { removed: true }),
      added('LOG_LEVEL', 'debug', { kind: 'plain' }),
    ];
    expect(holds(applyRows(CONFIG, rows), rows)).toBe(true);
    expect(holds(CONFIG, rows)).toBe(false);
  });

  it('holds the draft only once it has every change of it', () => {
    const rows = [
      added('SENTRY_DSN', 'x'),
      change('LOG_LEVEL', { removed: true }),
      change('STRIPE_KEY', { value: 'another' }),
    ];
    expect(holds(CONFIG, rows)).toBe(false);
    expect(holds(applyRows(CONFIG, rows.slice(0, 1)), rows)).toBe(false);
    expect(holds(applyRows(CONFIG, rows), rows)).toBe(true);
  });
});

describe('the steps announced', () => {
  it('tells what is encrypted from what the file changes', () => {
    expect(
      planOf([
        change('STRIPE_KEY', { value: 'x' }),
        added('SENTRY_DSN', 'y'),
        change('LOG_LEVEL', { value: 'debug' }),
        change('SMTP_PASSWORD', { removed: true }),
        change('PUBLIC_URL', {}),
      ]),
    ).toEqual({
      count: 4,
      stored: ['STRIPE_KEY', 'SENTRY_DSN'],
      file: { named: ['SENTRY_DSN'], written: ['LOG_LEVEL'], removed: ['SMTP_PASSWORD'] },
    });
  });
});

describe('the other applications that use a secret', () => {
  const application = (id: string, secrets: string[], serving: object | null = {}) =>
    ({ id, name: id, config: { secrets }, serving }) as unknown as ListedApplication;
  const rows = [change('STRIPE_KEY', { value: 'x' }), added('SENTRY_DSN', 'y')];

  it('are the running ones that keep the old value of it', () => {
    const found = otherUsers(
      [
        application('api', ['STRIPE_KEY']),
        application('worker', ['STRIPE_KEY', 'OTHER']),
        application('site', ['OTHER']),
      ],
      'api',
      rows,
      FACTS.stored,
    );
    expect(found).toEqual([{ id: 'worker', name: 'worker', secrets: ['STRIPE_KEY'] }]);
  });

  it('are none that runs nothing, and none for a secret that had no value', () => {
    expect(
      otherUsers(
        [
          application('never', ['STRIPE_KEY'], null),
          application('stopped', ['STRIPE_KEY'], { stop: true }),
          application('resting', ['STRIPE_KEY'], { maintenance: 'enter' }),
          application('waiting', ['SENTRY_DSN']),
        ],
        'api',
        rows,
        FACTS.stored,
      ),
    ).toEqual([]);
  });
});

describe('a pasted .env', () => {
  const TEXT = [
    'export SENTRY_DSN="https://fake@example.com/1"',
    'FEATURE_CHECKOUT=true',
    'STRIPE_KEY=sk_test_fake_2',
    'LOG_LEVEL=info',
    'PUBLIC_URL=https://example.com',
    'DATABASE_URL=postgres://user@db.example.com/x',
    'NOTHING=',
  ].join('\n');

  it('says what each line does to the variables there are', () => {
    const { lines } = readPasted(TEXT, VARIABLES, []);
    expect(lines.map(({ name, finding, kind }) => [name, finding, kind])).toEqual([
      ['SENTRY_DSN', 'new', 'secret'],
      ['FEATURE_CHECKOUT', 'new', 'plain'],
      ['STRIPE_KEY', 'replaces', 'secret'],
      ['LOG_LEVEL', 'same', null],
      ['PUBLIC_URL', 'replaces', 'plain'],
      ['DATABASE_URL', 'database', null],
      ['NOTHING', 'empty', null],
    ]);
  });

  it('starts as a secret, unless nobody would hide such a value', () => {
    expect(startsAs('PORT', '8080')).toBe('plain');
    expect(startsAs('SMTP_TIMEOUT', '30')).toBe('plain');
    expect(startsAs('NODE_ENV', 'production')).toBe('plain');
    expect(startsAs('PIN', '8080')).toBe('secret');
    expect(startsAs('PUBLIC_URL', 'https://example.com')).toBe('secret');
  });

  it('becomes rows, over the ones being changed already', () => {
    const rows = [change('STRIPE_KEY', { value: 'older' }), change('LOG_LEVEL', { removed: true })];
    const { lines } = readPasted(TEXT, VARIABLES, rows);
    let id = 0;
    const next = takePasted(VARIABLES, rows, lines, () => `new-${String(++id)}`);
    expect(next.map(({ name, value, kind, removed }) => [name, value, kind, removed])).toEqual([
      ['STRIPE_KEY', 'sk_test_fake_2', 'secret', false],
      ['LOG_LEVEL', 'info', 'plain', false],
      ['SENTRY_DSN', 'https://fake@example.com/1', 'secret', false],
      ['FEATURE_CHECKOUT', 'true', 'plain', false],
      ['PUBLIC_URL', 'https://example.com', 'plain', false],
    ]);
    expect(problemsOf(VARIABLES, next, FACTS).size).toBe(0);
  });

  it('never writes in the file the value of what is a secret there', () => {
    for (const rows of [[], [change('STRIPE_KEY', { removed: true })]]) {
      // Alone, this value would start as a plain one.
      const { lines } = readPasted('STRIPE_KEY=production', VARIABLES, rows);
      expect(lines).toMatchObject([{ kind: 'secret', secret: true }]);
      const forced = lines.map((line) => ({ ...line, kind: 'plain' as const }));
      const next = applyRows(
        CONFIG,
        takePasted(VARIABLES, rows, forced, () => 'new-1'),
      );
      expect(next.env).not.toHaveProperty('STRIPE_KEY');
      expect(next.secrets).toContain('STRIPE_KEY');
    }
  });

  it('never does for a secret that only the repository has yet', () => {
    // The page still shows the older file, where this variable is a plain one.
    const theirs = applyRows(CONFIG, [change('LOG_LEVEL', { kind: 'secret', value: 'x' })]);
    const { rows } = rebase([change('LOG_LEVEL', { value: 'debug' })], theirs);
    const { lines } = readPasted('LOG_LEVEL=trace', VARIABLES, rows);
    expect(lines).toMatchObject([{ kind: 'secret', secret: true }]);
    const forced = lines.map((line) => ({ ...line, kind: 'plain' as const }));
    const next = takePasted(VARIABLES, rows, forced, () => 'new-1');
    expect(next).toMatchObject([{ name: 'LOG_LEVEL', value: 'trace', kind: 'secret' }]);
    expect(applyRows(theirs, next).env).not.toHaveProperty('LOG_LEVEL');
  });
});
