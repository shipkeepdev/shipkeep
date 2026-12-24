import { parseShipkeepConfig, type ShipkeepConfig } from '@shipkeep/config-schema';

import { configYaml } from './config-diff';
import {
  applyEdits,
  CONFIG_FORMS,
  editIssues,
  type FieldValue,
  formatCommand,
  parseCommand,
  placeIssue,
  sameValue,
  sectionFields,
} from './config-form';

const base: ShipkeepConfig = {
  version: 1,
  name: 'billing',
  build: { type: 'image', image: 'ghcr.io/acme/billing:1.4' },
  run: { port: 3000, command: ['node', 'server.js'], healthcheck: { path: '/health' } },
  resources: { memory: '256Mi' },
  domains: ['app.example.com'],
  env: { LOG_LEVEL: 'info' },
  secrets: ['STRIPE_KEY'],
};
const edits = (changes: Record<string, FieldValue>) => new Map(Object.entries(changes));
const apply = (changes: Record<string, FieldValue>) => applyEdits(base, edits(changes));
/** What the form says of a draft, after the validator read it. */
const said = (changes: Record<string, FieldValue>) => {
  const next = apply(changes);
  const parsed = parseShipkeepConfig(configYaml(next));
  if (parsed.ok) return [];
  return parsed.issues.map((issue) => {
    const { field, section, at, message } = placeIssue(issue, next);
    return [section, field?.label, at, message];
  });
};

describe('applyEdits', () => {
  it('writes what changed and nothing else, on a copy', () => {
    const before = structuredClone(base);
    expect(
      apply({
        '/run/port': ' 8080 ',
        '/resources/cpu': '0.5',
        '/resources/memory': '256Mi',
        '/scale/replicas': '3',
        '/domains': ['app.example.com', ' www.example.com ', ''],
        '/env': [
          ['LOG_LEVEL', 'debug'],
          ['', ''],
          ['REGION', 'eu'],
        ],
        '/deploy/strategy': 'recreate',
        '/run/read_only_root': true,
      }),
    ).toEqual({
      ...base,
      run: { ...base.run, port: 8080, read_only_root: true },
      resources: { memory: '256Mi', cpu: '0.5' },
      scale: { replicas: 3 },
      domains: ['app.example.com', 'www.example.com'],
      env: { LOG_LEVEL: 'debug', REGION: 'eu' },
      deploy: { strategy: 'recreate' },
    });
    expect(base).toEqual(before);
  });

  it('removes an emptied value, and the map it leaves empty', () => {
    const next = apply({
      '/resources/memory': '',
      '/domains': [],
      '/env': [],
      '/run/command': '',
      '/run/healthcheck': false,
      // The field went with the health check: what it held is not written.
      '/run/healthcheck/path': '/ready',
    });
    expect(next).toEqual({
      version: 1,
      name: 'billing',
      build: base.build,
      run: { port: 3000 },
      secrets: ['STRIPE_KEY'],
    });
  });

  it('gives back the configuration when a change is undone, or only spaces changed', () => {
    expect(
      apply({
        '/run/port': '3000',
        '/run/command': 'node  server.js',
        '/run/healthcheck': true,
        '/deploy/strategy': 'rolling',
        '/domains': ['app.example.com', ' '],
      }),
    ).toEqual(base);
  });

  it('compares two values by what they write', () => {
    const same = (path: string, a: FieldValue, b: FieldValue) => {
      const field = Object.values(CONFIG_FORMS)
        .flat()
        .find((one) => one.path === path);
      return field && sameValue(field, a, b);
    };
    const line = ['A', '1'] as const;
    expect(
      same(
        '/env',
        [line],
        [
          ['A ', '1'],
          ['', ''],
        ],
      ),
    ).toBe(true);
    expect(same('/env', [line], [['A', '1 ']])).toBe(false);
    expect(same('/run/command', 'node server.js', " node  'server.js' ")).toBe(true);
    expect(same('/run/command', 'echo "a b"', 'echo a b')).toBe(false);
    // A quote left open writes nothing, and is still a change to correct.
    expect(same('/run/command', '', '"')).toBe(false);
    expect(same('/build/context', 'a b', 'a  b')).toBe(false);
    expect(same('/run/port', '3000', ' 03000 ')).toBe(true);
    // Not a number: it stays as typed, for the review to refuse it.
    expect(same('/run/port', '3000', '3000x')).toBe(false);
    expect(same('/run/port', '', '0')).toBe(false);
  });

  it('removes a release with its command, which it cannot do without', () => {
    const releasing: ShipkeepConfig = {
      ...base,
      release: { command: ['npm', 'run', 'migrate'], timeout: '5m' },
    };
    expect(applyEdits(releasing, edits({ '/release/command': '' }))).toEqual(base);
    expect(applyEdits(releasing, edits({ '/release/command': 'npm run seed' })).release).toEqual({
      command: ['npm', 'run', 'seed'],
      timeout: '5m',
    });
    // The port next to a start command stays.
    expect(applyEdits(releasing, edits({ '/run/command': '' })).run?.port).toBe(3000);
  });

  it('turns a health check on with its path', () => {
    const bare: ShipkeepConfig = { ...base, run: { port: 3000 } };
    expect(
      applyEdits(bare, edits({ '/run/healthcheck': true, '/run/healthcheck/path': '/ready' })).run,
    ).toEqual({ port: 3000, healthcheck: { path: '/ready' } });
  });

  it('keeps a health check without a path, which checks that the port opens', () => {
    const run = (values: Record<string, FieldValue>) => applyEdits(base, edits(values)).run;
    const command = base.run?.command;
    expect(run({ '/run/healthcheck/path': '' })).toEqual({ port: 3000, command, healthcheck: {} });
    expect(run({ '/run/healthcheck/path': '', '/run/healthcheck/start_period': '5m' })).toEqual({
      port: 3000,
      command,
      healthcheck: { start_period: '5m' },
    });
    expect(said({ '/run/healthcheck/path': '' })).toEqual([]);
  });

  it('asks for an automatic address, and removes it from the file when turned off', () => {
    const written = applyEdits(base, edits({ '/auto_domain': true }));
    expect(written.auto_domain).toBe(true);
    expect(sectionFields('domains', base).map((field) => field.path)).toContain('/auto_domain');
    expect(applyEdits(written, edits({ '/auto_domain': false }))).toEqual(base);
  });

  it('names the stage of a Dockerfile, and builds the last one again when emptied', () => {
    const built: ShipkeepConfig = { ...base, build: { type: 'dockerfile' } };
    const staged = applyEdits(built, edits({ '/build/target': 'node-app' }));
    expect(staged.build).toEqual({ type: 'dockerfile', target: 'node-app' });
    expect(applyEdits(staged, edits({ '/build/target': '' }))).toEqual(built);
  });

  it('reads back in its field each value it writes', () => {
    const written = apply({ '/run/command': 'sh -c "echo \\"hi\\" there"' });
    expect(written.run?.command).toEqual(['sh', '-c', 'echo "hi" there']);
    for (const fields of Object.values(CONFIG_FORMS))
      for (const field of fields) {
        const again = applyEdits(written, new Map([[field.path, field.read(written)]]));
        expect(again).toEqual(written);
      }
  });
});

describe('sectionFields', () => {
  const labels = (section: string, config: ShipkeepConfig) =>
    sectionFields(section, config).map((field) => field.label);

  it('has the fields that mean something in the configuration', () => {
    expect(labels('source', base)).toEqual(['Image']);
    expect(labels('source', { ...base, build: { type: 'dockerfile' } })).toEqual([
      'Build context',
      'Dockerfile',
      'Stage',
    ]);
    expect(labels('source', { ...base, build: { type: 'railpack' } })).toEqual(['Build context']);
    expect(labels('health', { ...base, run: { port: 80 } })).toEqual(['Enabled']);
    expect(labels('health', base)).toHaveLength(7);
    expect(labels('danger', base)).toEqual([]);
    expect(labels('limits', { version: 1, name: 'x', compose: { file: 'compose.yml' } })).toEqual(
      [],
    );
  });
});

describe('a command', () => {
  it('is split into words by its spaces and quotes, never by a shell', () => {
    const cases: [string, string[]][] = [
      ['node server.js', ['node', 'server.js']],
      ['  npm   run  start ', ['npm', 'run', 'start']],
      ["sh -c 'a; b && c'", ['sh', '-c', 'a; b && c']],
      ['echo "" $HOME `id` $(id)', ['echo', '', '$HOME', '`id`', '$(id)']],
      ['a\\ b "c \\" d" C:\\dir', ['a b', 'c " d', 'C:\\dir']],
    ];
    for (const [line, words] of cases) {
      expect(parseCommand(line)).toEqual(words);
      expect(parseCommand(formatCommand(words))).toEqual(words);
    }
    expect(parseCommand('echo "half')).toBeNull();
    expect(parseCommand('')).toEqual([]);
  });
});

describe('what is wrong with a draft', () => {
  it('names the field and its line, without the schema’s patterns', () => {
    expect(said({ '/run/port': '' })).toEqual([
      ['general', 'Exposed port', null, 'must be integer'],
    ]);
    expect(said({ '/run/port': '70000' })).toEqual([
      ['general', 'Exposed port', null, 'must be <= 65535'],
    ]);
    expect(said({ '/domains': ['ok.example.com', '', 'Nope'] })).toEqual([
      ['domains', 'Domains', 'Nope', 'must be a domain in lowercase, as in app.example.com'],
    ]);
    expect(said({ '/env': [['log-level', 'x']] })).toEqual([
      ['env', 'Variables', 'log-level', 'must have a name in capital letters, digits and _'],
    ]);
    expect(said({ '/run/healthcheck/path': 'ready' })).toEqual([
      ['health', 'Path', null, 'must start with /'],
    ]);
    expect(said({ '/run/healthcheck/interval': '90s' })).toEqual([
      ['health', 'Interval', null, 'must be between 1s and 1m'],
    ]);
    expect(said({ '/resources/memory': '1Mi' })).toEqual([
      ['limits', 'Memory', null, 'must be between 6Mi and 1Ti'],
    ]);
    expect(said({ '/secrets': ['LOG_LEVEL'] })).toEqual([
      ['env', 'Secrets', 'LOG_LEVEL', 'is already declared in env'],
    ]);
    expect(placeIssue({ path: '/volumes/0/path', message: 'is already mounted' }, base)).toEqual({
      field: null,
      section: null,
      at: '/volumes/0/path',
      message: 'is already mounted',
    });
  });

  it('says what the configuration could not even hold', () => {
    const issues = (changes: Record<string, FieldValue>) => editIssues(base, edits(changes));
    expect(issues({ '/run/command': 'echo "half' })).toEqual([
      { path: '/run/command', message: 'has a quote that is never closed' },
    ]);
    expect(
      issues({
        '/env': [
          ['A', '1'],
          [' A ', '2'],
        ],
      }),
    ).toEqual([{ path: '/env/A', message: 'is there twice' }]);
    expect(issues({ '/env': [['', 'lost']] })).toEqual([
      { path: '/env', message: 'has a value without a name' },
    ]);
    expect(
      issues({
        '/env': [
          ['', ''],
          ['A', ''],
        ],
        '/run/command': 'true',
      }),
    ).toEqual([]);
  });
});
