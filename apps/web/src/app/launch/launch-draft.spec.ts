import { type RepositoryProposal } from './launch-api';
import {
  askAlso,
  configOf,
  configuredDraft,
  type DraftVariable,
  emptyVariable,
  fillIn,
  keepAnswers,
  type LaunchDraft,
  type LaunchPlace,
  launchRequest,
  MAX_SECRETS,
  newDraft,
  NOTHING_THERE,
  openQuestions,
  portOf,
  readEnvFile,
  slugOf,
} from './launch-draft';

const PROPOSAL: RepositoryProposal = {
  name: 'storefront',
  configPath: 'shipkeep.yml',
  build: { type: 'dockerfile', dockerfile: 'Dockerfile' },
  dockerfiles: [],
  language: null,
  ports: [3000],
  portVariable: false,
  commandUnknown: false,
  variables: ['STRIPE_KEY', 'LOG_LEVEL'],
  volumes: ['/app/uploads'],
  leftOut: 0,
  config: {
    version: 1,
    name: 'storefront',
    build: { type: 'dockerfile', dockerfile: 'Dockerfile' },
    run: { port: 3000 },
    auto_domain: true,
    volumes: [{ name: 'uploads', path: '/app/uploads' }],
  },
};
const PLACE: LaunchPlace = {
  projectId: null,
  projectName: 'Storefront',
  environmentId: null,
  environmentName: 'production',
  deployEachPush: true,
  writeMode: 'pull_request',
};
const SOURCE = { installationId: 31, repositoryId: 701, branch: 'main', directory: '' };
const variable = (name: string, change: Partial<DraftVariable> = {}): DraftVariable => ({
  ...emptyVariable(name),
  ...change,
});
const answered = (change: Partial<LaunchDraft> = {}): LaunchDraft => ({
  ...newDraft(PROPOSAL),
  variables: [],
  ...change,
});
const about = (draft: LaunchDraft, place = PLACE, facts = NOTHING_THERE, proposal = PROPOSAL) =>
  openQuestions(proposal, draft, place, facts).map((question) => question.about);

describe('the first draft', () => {
  it('takes what was found, and makes every variable a secret until someone says otherwise', () => {
    expect(newDraft(PROPOSAL)).toEqual({
      name: 'storefront',
      port: '3000',
      command: '',
      published: true,
      variables: [
        { name: 'STRIPE_KEY', source: 'secret', value: '', database: '' },
        { name: 'LOG_LEVEL', source: 'secret', value: '', database: '' },
      ],
      volumes: [{ name: 'uploads', path: '/app/uploads', kept: true }],
    });
    const { run: _run, ...config } = PROPOSAL.config;
    expect(newDraft({ ...PROPOSAL, config }).port).toBe('');
  });

  it('keeps the answers when the repository is read again, and the variables written by hand', () => {
    const before = answered({
      variables: [
        variable('STRIPE_KEY', { value: 'fake' }),
        variable('GONE', { value: 'fake' }),
        variable('MINE', { source: 'plain', value: 'yes', added: true }),
      ],
    });
    const found = newDraft(PROPOSAL);
    expect(keepAnswers(before, found, found).variables).toEqual([
      variable('STRIPE_KEY', { value: 'fake' }),
      variable('LOG_LEVEL'),
      variable('MINE', { source: 'plain', value: 'yes', added: true }),
    ]);
  });

  it('keeps what a person changed, and takes the new proposal for the rest', () => {
    const found = newDraft(PROPOSAL);
    const next = newDraft({
      ...PROPOSAL,
      name: 'shop',
      config: {
        ...PROPOSAL.config,
        name: 'shop',
        run: { port: 8080 },
        volumes: [
          { name: 'uploads', path: '/app/uploads' },
          { name: 'cache', path: '/app/cache' },
        ],
      },
    });
    expect(keepAnswers(found, found, next)).toEqual(next);
    const changed: LaunchDraft = {
      ...found,
      port: '4000',
      command: 'node .',
      published: false,
      volumes: found.volumes.map((volume) => ({ ...volume, kept: false })),
    };
    expect(keepAnswers(changed, found, next)).toMatchObject({
      name: 'shop',
      port: '4000',
      command: 'node .',
      published: false,
      volumes: [
        { path: '/app/uploads', kept: false },
        { path: '/app/cache', kept: true },
      ],
    });
  });

  it('asks for another missing secret beside those already given', () => {
    const given = {
      ...configuredDraft(['SMTP_PASSWORD']),
      variables: [variable('SMTP_PASSWORD', { required: true, value: 'fake' })],
    };
    expect(askAlso(given, ['SMTP_PASSWORD', 'STRIPE_KEY']).variables).toEqual([
      variable('SMTP_PASSWORD', { required: true, value: 'fake' }),
      variable('STRIPE_KEY', { required: true }),
    ]);
  });
});

describe('what is still to be answered', () => {
  it('is nothing once everything is known', () => {
    expect(about(answered())).toEqual([]);
  });

  it('is what was not found, and nothing else', () => {
    expect(about(newDraft(PROPOSAL))).toEqual(['variables']);
    expect(openQuestions(PROPOSAL, newDraft(PROPOSAL), PLACE, NOTHING_THERE)[0]?.count?.n).toBe(2);
    expect(about(answered({ port: '' }))).toEqual(['port']);
    expect(about(answered({ name: 'Storefront' }))).toEqual(['name']);
    expect(
      about(answered(), PLACE, NOTHING_THERE, { ...PROPOSAL, dockerfiles: ['a/Dockerfile', 'b'] }),
    ).toEqual(['build']);
    expect(about(answered(), PLACE, NOTHING_THERE, { ...PROPOSAL, commandUnknown: true })).toEqual([
      'command',
    ]);
    const unclosed = answered({ command: 'node "server.js' });
    const unknown = { ...PROPOSAL, commandUnknown: true };
    expect(about(unclosed, PLACE, NOTHING_THERE, unknown)).toEqual(['command']);
    // Its Dockerfile says it now: what was typed before is not asked, nor written.
    expect(about(unclosed)).toEqual([]);
  });

  it('counts a variable the environment has, or that is left out, as answered', () => {
    const draft = answered({ variables: [variable('STRIPE_KEY')] });
    expect(about(draft)).toEqual(['variables']);
    expect(about(draft, PLACE, { secrets: new Set(['STRIPE_KEY']), databases: [] })).toEqual([]);
    expect(about(answered({ variables: [variable('A', { source: 'out' })] }))).toEqual([]);
    expect(about(answered({ variables: [variable('A', { source: 'plain' })] }))).toEqual([
      'variables',
    ]);
    const connected = answered({
      variables: [variable('DATABASE_URL', { source: 'database', database: 'shop-db' })],
    });
    expect(about(connected)).toEqual(['variables']);
    expect(about(connected, PLACE, { secrets: new Set(), databases: ['shop-db'] })).toEqual([]);
  });

  it('is where it goes, when a name cannot be used', () => {
    expect(about(answered(), { ...PLACE, projectName: '42' })).toEqual(['place']);
    expect(about(answered(), { ...PLACE, environmentName: 'Prod uction' })).toEqual(['place']);
    expect(
      about(answered(), { ...PLACE, projectId: 'p', environmentId: 'e', environmentName: '' }),
    ).toEqual([]);
  });

  it('bounds the secrets of one request', () => {
    const variables = Array.from({ length: MAX_SECRETS + 1 }, (_, n) =>
      variable(`SECRET_${String(n)}`, { value: 'fake' }),
    );
    expect(about(answered({ variables }))).toEqual(['variables']);
    expect(about(answered({ variables: variables.slice(1) }))).toEqual([]);
  });

  it('is only the values, for a directory that has its own shipkeep.yml', () => {
    const draft = configuredDraft(['SMTP_PASSWORD']);
    expect(draft.variables).toEqual([variable('SMTP_PASSWORD', { required: true })]);
    expect(openQuestions(null, draft, PLACE, NOTHING_THERE).map((one) => one.about)).toEqual([
      'variables',
    ]);
    expect(openQuestions(null, configuredDraft(), PLACE, NOTHING_THERE)).toEqual([]);
  });
});

describe('the file the answers make', () => {
  it('names the secrets and never holds their values', () => {
    const config = configOf(
      { ...PROPOSAL, commandUnknown: true },
      answered({
        name: 'shop',
        port: '8080',
        command: 'node "my server.js"',
        variables: [
          variable('STRIPE_KEY', { value: 'sk_test_fake' }),
          variable('LOG_LEVEL', { source: 'plain', value: 'warn' }),
          variable('DATABASE_URL', { source: 'database', database: 'shop-db' }),
          variable('UNUSED', { source: 'out', value: 'x' }),
        ],
      }),
    );
    expect(config).toEqual({
      version: 1,
      name: 'shop',
      build: { type: 'dockerfile', dockerfile: 'Dockerfile' },
      run: { command: ['node', 'my server.js'], port: 8080 },
      auto_domain: true,
      env: { LOG_LEVEL: 'warn' },
      secrets: ['STRIPE_KEY'],
      volumes: [{ name: 'uploads', path: '/app/uploads' }],
      databases: [{ ref: 'shop-db', env: 'DATABASE_URL' }],
    });
    expect(JSON.stringify(config)).not.toContain('sk_test_fake');
  });

  it('leaves out what is refused: the address, the volume, the port not known yet', () => {
    const config = configOf(
      PROPOSAL,
      answered({
        port: '70000',
        published: false,
        volumes: [{ name: 'uploads', path: '/app/uploads', kept: false }],
      }),
    );
    expect(Object.keys(config)).toEqual(['version', 'name', 'build']);
  });

  it('gives PORT to an application that reads it', () => {
    const config = configOf({ ...PROPOSAL, portVariable: true }, answered({ port: '4000' }));
    expect(config.env).toEqual({ PORT: '4000' });
  });
});

describe('the request', () => {
  it('creates the project and the environment, with the values beside the file', () => {
    const draft = answered({ variables: [variable('STRIPE_KEY', { value: 'sk_test_fake' })] });
    const request = launchRequest(SOURCE, PROPOSAL, draft, PLACE, NOTHING_THERE);
    expect(request).toMatchObject({
      ...SOURCE,
      newProject: { name: 'Storefront', slug: 'storefront', gitWriteMode: 'pull_request' },
      newEnvironment: { name: 'production', deployEachPush: true },
      secrets: [{ name: 'STRIPE_KEY', value: 'sk_test_fake' }],
    });
    expect(JSON.stringify(request.config)).not.toContain('sk_test_fake');
  });

  it('uses what is there, and never sends a secret the environment has', () => {
    const request = launchRequest(
      SOURCE,
      null,
      configuredDraft(['STRIPE_KEY']),
      { ...PLACE, projectId: 'p', environmentId: 'e' },
      { secrets: new Set(['STRIPE_KEY']), databases: [] },
    );
    expect(request).toEqual({ ...SOURCE, projectId: 'p', environmentId: 'e' });
    const added = launchRequest(
      SOURCE,
      null,
      configuredDraft(),
      { ...PLACE, projectId: 'p' },
      NOTHING_THERE,
    );
    expect(added).toMatchObject({ projectId: 'p', newEnvironment: { name: 'production' } });
  });
});

describe('a pasted .env', () => {
  it('reads what the usual tools write', () => {
    const { values, refused } = readEnvFile(
      [
        '# Payments',
        'export STRIPE_KEY="sk_test_fake"',
        "SINGLE='a # b $HOME'",
        'BARE=plain value # a comment',
        'HASH=abc#def',
        'EMPTY=',
        'SPACED = around ',
        'LINES="one\\ntwo"',
        'KEY="first',
        'second"',
        'lower_case=refused',
        'not a line',
      ].join('\r\n'),
    );
    expect(Object.fromEntries(values)).toEqual({
      STRIPE_KEY: 'sk_test_fake',
      SINGLE: 'a # b $HOME',
      BARE: 'plain value',
      HASH: 'abc#def',
      EMPTY: '',
      SPACED: 'around',
      LINES: 'one\ntwo',
      KEY: 'first\r\nsecond',
    });
    expect(refused).toBe(1);
  });

  it('fills in what is asked, adds the rest, and leaves the databases chosen', () => {
    const values = new Map([
      ['STRIPE_KEY', 'fake'],
      ['LOG_LEVEL', ''],
      ['UNUSED', 'now'],
      ['DATABASE_URL', 'postgres://example.com'],
      ['MORE', 'fake'],
    ]);
    const before = [
      variable('STRIPE_KEY'),
      variable('LOG_LEVEL'),
      variable('UNUSED', { source: 'out' }),
      variable('DATABASE_URL', { source: 'database', database: 'shop-db' }),
    ];
    expect(fillIn(before, values)).toEqual([
      variable('STRIPE_KEY', { value: 'fake' }),
      variable('LOG_LEVEL'),
      variable('UNUSED', { value: 'now' }),
      variable('DATABASE_URL', { source: 'database', database: 'shop-db' }),
      variable('MORE', { value: 'fake', added: true }),
    ]);
    expect(fillIn(before, values, false)).toHaveLength(4);
  });
});

describe('names and ports', () => {
  it('makes an identifier from any name', () => {
    expect(slugOf('  Café & Thé 2 ')).toBe('cafe-the-2');
    expect(slugOf('42 rue')).toBe('rue');
    expect(slugOf('日本')).toBe('');
    expect(slugOf(`${'a'.repeat(39)}-b`)).toBe('a'.repeat(39));
  });

  it('takes a port as shipkeep.yml does', () => {
    expect(portOf(' 8080 ')).toBe(8080);
    for (const text of ['', '0', '65536', '80a', '-1', '1e3']) expect(portOf(text)).toBeNull();
  });
});
