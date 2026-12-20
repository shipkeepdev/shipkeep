import type { ShipkeepConfig } from '../gen/shipkeep-config.js';

import { validateShipkeepConfig } from './validate.js';
import { cpuMillicores, durationInMs, sizeInBytes, valueIssues } from './values.js';

const base: ShipkeepConfig = {
  version: 1,
  name: 'api',
  build: { type: 'image', image: 'nginx' },
  run: { port: 80 },
};

describe('reading shipkeep.yml values', () => {
  it('reads cores and millicores', () => {
    expect([cpuMillicores('0.5'), cpuMillicores('2'), cpuMillicores('250m')]).toEqual([
      500, 2000, 250,
    ]);
    expect(cpuMillicores('0.0004')).toBeCloseTo(0.4);
    expect([cpuMillicores('half'), cpuMillicores('-1'), cpuMillicores('1e3')]).toEqual([
      NaN,
      NaN,
      NaN,
    ]);
  });

  it('reads sizes in decimal and binary units', () => {
    expect([sizeInBytes('512Mi'), sizeInBytes('1G'), sizeInBytes('1024')]).toEqual([
      536_870_912, 1_000_000_000, 1024,
    ]);
    expect([sizeInBytes('1Pi'), sizeInBytes('512MB')]).toEqual([NaN, NaN]);
  });

  it('reads Go-style durations', () => {
    expect([durationInMs('30s'), durationInMs('1m30s'), durationInMs('500ms')]).toEqual([
      30_000, 90_000, 500,
    ]);
    expect([durationInMs('1d'), durationInMs('10 s')]).toEqual([NaN, NaN]);
  });
});

describe('valueIssues', () => {
  const issues = (extra: Partial<ShipkeepConfig>) => valueIssues({ ...base, ...extra });

  it('accepts a configuration without resources and one at each limit', () => {
    expect(issues({})).toEqual([]);
    expect(issues({ resources: { cpu: '1m', memory: '6Mi' } })).toEqual([]);
    expect(issues({ resources: { cpu: '256', memory: '1Ti' } })).toEqual([]);
    expect(issues({ resources: { cpu: '256000m', memory: '6291456' } })).toEqual([]);
  });

  it('refuses a CPU limit the agent would refuse, or that cannot be counted', () => {
    for (const cpu of ['257', '256001m', '256.001', '9999999999999999'])
      expect(issues({ resources: { cpu } })).toEqual([
        { path: '/resources/cpu', message: 'must be at most 256 CPUs' },
      ]);
  });

  it('refuses memory below what Docker accepts or above what the agent accepts', () => {
    for (const memory of ['5Mi', '6291455', '6M', '2Ti', `${'9'.repeat(30)}Ti`])
      expect(issues({ resources: { cpu: '1', memory } })).toEqual([
        { path: '/resources/memory', message: 'must be between 6Mi and 1Ti' },
      ]);
  });

  it('refuses every duration the pipeline reads when it cannot be counted', () => {
    const endless = `${'9'.repeat(29)}h`;
    expect(
      issues({
        run: {
          port: 80,
          healthcheck: { path: '/', interval: endless, timeout: endless, start_period: endless },
        },
        release: { command: ['migrate'], timeout: endless },
        deploy: { drain_timeout: endless },
      }).map((issue) => issue.path),
    ).toEqual([
      '/run/healthcheck/interval',
      '/run/healthcheck/timeout',
      '/run/healthcheck/start_period',
      '/release/timeout',
      '/deploy/drain_timeout',
    ]);
    expect(issues({ deploy: { drain_timeout: '720h' } })).toEqual([]);
  });

  it('refuses a health check outside what the agent takes', () => {
    const check = (timing: { interval?: string; timeout?: string; start_period?: string }) =>
      issues({ run: { port: 80, healthcheck: { path: '/', ...timing } } });
    for (const [field, values, message] of [
      ['interval', ['0s', '999ms', '61s', '720h'], 'must be between 1s and 1m'],
      ['timeout', ['0s', '99ms', '61s'], 'must be between 100ms and 1m'],
      ['start_period', ['601s', '1h'], 'must be between 0s and 10m'],
    ] as const)
      for (const value of values)
        // One explanation for one value, whatever the default beside it.
        expect(check({ [field]: value }), `${field} ${value}`).toEqual([
          { path: `/run/healthcheck/${field}`, message },
        ]);
    for (const timing of [
      { interval: '1s', timeout: '100ms', start_period: '0s' },
      { interval: '1m', timeout: '1m', start_period: '10m' },
    ])
      expect(check(timing)).toEqual([]);
  });

  it('refuses a health check that waits longer than its interval, defaults included', () => {
    const check = (timing: { interval?: string; timeout?: string }) =>
      issues({ run: { port: 80, healthcheck: { path: '/', ...timing } } });
    const tooLong = [
      { path: '/run/healthcheck/timeout', message: 'must be at most the interval, 5s by default' },
    ];
    expect(check({ timeout: '5001ms' })).toEqual(tooLong);
    expect(check({ interval: '10s', timeout: '1m' })).toEqual(tooLong);
    expect(check({ interval: '1s' })).toEqual([
      { path: '/run/healthcheck/interval', message: 'must be at least the timeout, 2s by default' },
    ]);
    for (const timing of [
      {},
      { timeout: '5s' },
      { interval: '2s' },
      { interval: '1m', timeout: '60s' },
    ])
      expect(check(timing)).toEqual([]);
  });

  it('refuses a second replica beside volumes, saying why', () => {
    const volumes = [{ name: 'uploads', path: '/app/uploads' }];
    for (const replicas of [2, 100])
      expect(issues({ volumes, scale: { replicas } })).toEqual([
        {
          path: '/scale/replicas',
          message:
            'must be 1 with volumes: two containers writing the same files would corrupt them',
        },
      ]);
    expect(issues({ volumes, scale: { replicas: 1 } })).toEqual([]);
    expect(issues({ volumes, scale: {} })).toEqual([]);
    expect(issues({ volumes })).toEqual([]);
    expect(issues({ volumes: [], scale: { replicas: 3 } })).toEqual([]);
    expect(issues({ scale: { replicas: 3 } })).toEqual([]);
  });

  it('refuses an explicit rolling strategy with volumes, saying why (ADR 0038)', () => {
    const volumes = [{ name: 'uploads', path: '/app/uploads' }];
    expect(issues({ volumes, deploy: { strategy: 'rolling' } })).toEqual([
      {
        path: '/deploy/strategy',
        message:
          'must be recreate with volumes: two releases writing the same files would corrupt them',
      },
    ]);
    expect(issues({ volumes, deploy: { strategy: 'recreate' } })).toEqual([]);
    expect(issues({ volumes, deploy: { drain_timeout: '5s' } })).toEqual([]);
    expect(issues({ volumes: [], deploy: { strategy: 'rolling' } })).toEqual([]);
  });

  it('refuses two volumes with one name, or at one path however it is written', () => {
    const at = (...paths: string[]) =>
      issues({ volumes: paths.map((path, index) => ({ name: `v${String(index)}`, path })) });
    expect(
      issues({
        volumes: [
          { name: 'data', path: '/a' },
          { name: 'cache', path: '/b' },
          { name: 'data', path: '/c' },
        ],
      }),
    ).toEqual([{ path: '/volumes/2/name', message: 'is already the name of another volume' }]);
    expect(at('/a', '/a/b', '/ab')).toEqual([]);
    for (const same of ['/data', '/data/', '//data', '/./data/.'])
      expect(at('/data', same)).toEqual([
        { path: '/volumes/1/path', message: 'is already mounted' },
      ]);
    // With a read-only root, /tmp is the container's own (ADR 0022).
    const tmp = { volumes: [{ name: 'scratch', path: '/tmp/' }] };
    expect(issues(tmp)).toEqual([]);
    expect(issues({ ...tmp, run: { port: 80, read_only_root: true } })).toEqual([
      { path: '/volumes/0/path', message: 'is already mounted' },
    ]);
    for (const path of ['//proc', '/./etc/app', '/run', '//var/run/x', '//', '/a..b'])
      expect(at(path)).toEqual([
        {
          path: '/volumes/0/path',
          message: 'must be outside /proc, /sys, /dev, /etc, /run and /var/run',
        },
      ]);
    expect(at('/process', '/runtime', '/var/runner')).toEqual([]);
  });

  it('bounds the size a volume is declared with', () => {
    const sized = (...sizes: string[]) =>
      issues({
        volumes: sizes.map((size, i) => ({ name: `v-${String(i)}`, path: `/${String(i)}`, size })),
      });
    expect(sized('64Mi', '16Ti', '5Gi')).toEqual([]);
    expect(sized('5Gi', '63Mi', '17Ti')).toEqual(
      [1, 2].map((i) => ({
        path: `/volumes/${String(i)}/size`,
        message: 'must be between 64Mi and 16Ti',
      })),
    );
  });

  it('refuses a variable declared twice, in env, secrets or databases (ADR 0038)', () => {
    const database = (env: string) => ({ ref: 'orders-db', env });
    expect(
      issues({
        env: { LOG_LEVEL: 'info', TOKEN: 'x' },
        secrets: ['TOKEN', 'API_KEY'],
        databases: [database('LOG_LEVEL'), database('API_KEY'), database('URL'), database('URL')],
      }),
    ).toEqual([
      { path: '/secrets/0', message: 'is already declared in env' },
      { path: '/databases/0/env', message: 'is already declared in env' },
      { path: '/databases/1/env', message: 'is already declared in secrets' },
      { path: '/databases/3/env', message: 'is already declared in databases' },
    ]);
    // One database may have two names.
    expect(
      issues({ env: { A: '1' }, secrets: ['B'], databases: [database('C'), database('D')] }),
    ).toEqual([]);
  });

  // The same texts as lib/config/values_test.go, with the same answers.
  it('refuses every text the agent refuses, counting bytes as it does', () => {
    expect(
      valueIssues({
        version: 1,
        name: 'api',
        build: { type: 'dockerfile' },
        run: { port: 3000, command: ['serve', 'a\0b'], healthcheck: { path: '//a b' } },
        release: { command: ['é'.repeat(2049)], timeout: '61m' },
        env: { B: '\0', A: 'é'.repeat(16_385) },
        domains: ['a.example.com', 'example.xn--p1ai'],
      }),
    ).toEqual([
      { path: '/run/command/1', message: 'must be at most 4096 bytes, without a NUL' },
      { path: '/release/command/0', message: 'must be at most 4096 bytes, without a NUL' },
      { path: '/env/A', message: 'must be at most 32768 bytes, without a NUL' },
      { path: '/env/B', message: 'must be at most 32768 bytes, without a NUL' },
      {
        path: '/run/healthcheck/path',
        message:
          'must be at most 2048 bytes, start with one slash, and have no space, # or backslash',
      },
      { path: '/release/timeout', message: 'must be between 1s and 1h' },
      { path: '/domains/1', message: 'must end with letters only, as in example.com' },
    ]);
  });

  it('refuses a build the agent would refuse (#728)', () => {
    const issues = (build: object) =>
      valueIssues({
        version: 1,
        name: 'api',
        build: { type: 'dockerfile', ...build },
        run: { port: 3000 },
      });
    const refused = [
      {
        path: '/build/context',
        message:
          'must be at most 255 characters, in parts of letters, digits and . _ @ + -, none of which starts with a dot',
      },
      {
        path: '/build/dockerfile',
        message:
          'must be at most 255 characters, in parts of letters, digits and . _ @ + -, none of which starts with a dot',
      },
    ];
    expect(issues({ context: '.docker/api', dockerfile: 'api/.hidden/Dockerfile' })).toEqual(
      refused,
    );
    expect(issues({ context: 'my app', dockerfile: 'déploiement/Dockerfile' })).toEqual(refused);
    expect(issues({ context: `${'a/'.repeat(127)}aa` })).toEqual([refused[0]]);
    expect(issues({ args: { LABEL: 'é'.repeat(2049) } })).toEqual([
      { path: '/build/args/LABEL', message: 'must be at most 4096 bytes, without a NUL' },
    ]);
    expect(issues({ context: `./${'a/'.repeat(126)}a`, dockerfile: './/Dockerfile.prod' })).toEqual(
      [],
    );
  });

  it('counts the variables of env, secrets and databases together', () => {
    const named = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => `${prefix}${String(index)}`);
    const of = (secrets: number) =>
      valueIssues({
        version: 1,
        name: 'api',
        build: { type: 'dockerfile' },
        run: { port: 3000 },
        env: Object.fromEntries(named('E', 150).map((name) => [name, 'x'])),
        secrets: named('S', secrets),
        databases: [{ ref: 'orders-db', env: 'URL' }],
      });
    expect(of(105)).toEqual([]);
    expect(of(106)).toEqual([
      { path: '', message: 'has more than 256 variables in env, secrets and databases together' },
    ]);
  });

  it('is part of the validation every consumer runs', () => {
    expect(validateShipkeepConfig({ ...base, resources: { memory: '5Mi' } })).toEqual({
      ok: false,
      issues: [{ path: '/resources/memory', message: 'must be between 6Mi and 1Ti' }],
    });
    expect(validateShipkeepConfig({ ...base, resources: { memory: '6Mi' } }).ok).toBe(true);
  });
});
