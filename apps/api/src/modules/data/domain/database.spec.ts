import { Secret } from '@shipkeep/domain';

import {
  acceptsConnections,
  ask,
  connectionString,
  databaseContainer,
  DATABASE_STATES,
  type DatabaseOperation,
  imageVersion,
  isUnderway,
  largerSize,
  newDatabase,
  newerImage,
  newPassword,
  nextLogin,
  outcomeOf,
  resizedTo,
  runsDatabases,
  sameLimits,
  sameSize,
  sizeOf,
} from './database';

const GiB = 2 ** 30;

describe('the operations of a database (ADR 0038)', () => {
  it('starts, stops and restarts from the states where that means something', () => {
    const table = Object.fromEntries(
      DATABASE_STATES.map((state) => [
        state,
        (
          [
            'start',
            'stop',
            'restart',
            'update',
            'resize',
            'rotate',
            'delete',
          ] as DatabaseOperation[]
        ).map((operation) => {
          try {
            return ask(state, operation);
          } catch (error: unknown) {
            return (error as { code: string }).code;
          }
        }),
      ]),
    );
    const busy = Array.from({ length: 7 }, () => 'database_busy');
    expect(table).toEqual({
      creating: busy,
      restoring: busy,
      starting: busy,
      restarting: busy,
      stopping: busy,
      updating: busy,
      resizing: busy,
      rotating: busy,
      switching: busy,
      deleting: busy,
      running: [
        'database_running',
        'stopping',
        'restarting',
        'updating',
        'resizing',
        'rotating',
        'deleting',
      ],
      // Its update would start it: that is asked first.
      stopped: ['starting', ...Array.from({ length: 5 }, () => 'database_stopped'), 'deleting'],
      // A creation or an operation that failed is tried again, or given up.
      failed: [
        'starting',
        'stopping',
        'database_failed',
        'database_failed',
        'database_failed',
        'database_failed',
        'deleting',
      ],
    });
    expect(
      DATABASE_STATES.filter(isUnderway)
        .filter((state) => state !== 'deleting')
        .map(outcomeOf),
    ).toEqual([
      ...['running', 'running', 'running', 'running', 'stopped'],
      ...['running', 'running', 'running', 'running'],
    ]);
  });

  it('never starts one that waits for its backup without it', () => {
    for (const state of ['stopped', 'failed'] as const)
      expect(ask(state, 'start', true)).toBe('restoring');
    expect(ask('failed', 'stop', true)).toBe('stopping');
    expect(ask('failed', 'delete', true)).toBe('deleting');
    expect(acceptsConnections('restoring')).toBe(false);
  });
});

describe('another size for a database (#814)', () => {
  const postgresql = {
    engine: 'postgresql',
    cpuMillis: 1000,
    memoryBytes: GiB,
    diskBytes: 10 * GiB,
  };
  const redis = { ...postgresql, engine: 'redis' };

  it('changes what is given, and leaves the rest as it is', () => {
    expect(resizedTo(postgresql, GiB, { memoryBytes: 4 * GiB })).toEqual({
      cpuMillis: 1000,
      memoryBytes: 4 * GiB,
      diskBytes: 10 * GiB,
    });
    expect(resizedTo(postgresql, GiB, { cpuMillis: 250, diskBytes: 2 * GiB })).toEqual({
      cpuMillis: 250,
      memoryBytes: GiB,
      diskBytes: 2 * GiB,
    });
    // A later release may ask for more: what nobody touches is not judged again.
    const small = { ...postgresql, engine: 'mysql', memoryBytes: GiB / 4 };
    expect(resizedTo(small, null, { cpuMillis: 2000 }).memoryBytes).toBe(GiB / 4);
  });

  it.each([
    ['postgresql', {}],
    ['postgresql', { cpuMillis: 99 }],
    ['postgresql', { cpuMillis: 256_001 }],
    ['postgresql', { cpuMillis: 1000.5 }],
    ['postgresql', { memoryBytes: GiB / 4 - 1 }],
    ['postgresql', { memoryBytes: Number.NaN }],
    ['postgresql', { diskBytes: -GiB }],
    ['postgresql', { diskBytes: 2 ** 60 }],
    ['mysql', { memoryBytes: GiB / 4 }],
    ['mongodb', { memoryBytes: GiB - 1 }],
    ['mongodb', { diskBytes: 5 * GiB - 1 }],
    // Its disk follows its memory: 1.32 times as much.
    ['redis', { memoryBytes: 8 * GiB }],
    ['redis', { diskBytes: GiB }],
  ])('keeps the limits of %s: %j is refused', (engine, change) => {
    expect(() => resizedTo({ ...postgresql, engine }, 0, change)).toThrow(
      expect.objectContaining({ code: 'invalid_database_size' }) as Error,
    );
  });

  it('gives Redis more memory with the disk that it calls for', () => {
    const disk = Math.ceil(1.32 * 8 * GiB);
    expect(resizedTo(redis, GiB, { memoryBytes: 8 * GiB, diskBytes: disk })).toMatchObject({
      memoryBytes: 8 * GiB,
      diskBytes: disk,
    });
    // Neither is touched: the two are left alone.
    const odd = { ...redis, memoryBytes: 8 * GiB };
    expect(resizedTo(odd, GiB, { cpuMillis: 2000 })).toMatchObject({ cpuMillis: 2000 });
  });

  it('never declares a disk smaller than the data, nor guesses what the data takes', () => {
    const to = (diskBytes: number, usedBytes: number | null) => () =>
      resizedTo(postgresql, usedBytes, { diskBytes });
    const refused = (code: string) => expect.objectContaining({ code }) as Error;
    expect(to(4 * GiB, 4 * GiB)().diskBytes).toBe(4 * GiB);
    expect(to(4 * GiB, 4 * GiB + 1)).toThrow(refused('database_larger_than_disk'));
    // Past its size already: raised, but not enough.
    expect(to(11 * GiB, 12 * GiB)).toThrow(refused('database_larger_than_disk'));
    expect(to(20 * GiB, 12 * GiB)().diskBytes).toBe(20 * GiB);
    expect(to(4 * GiB, null)).toThrow(refused('database_not_measured'));
    expect(to(20 * GiB, null)().diskBytes).toBe(20 * GiB);
    // Its limits may change meanwhile.
    expect(resizedTo(postgresql, 12 * GiB, { cpuMillis: 2000 }).diskBytes).toBe(10 * GiB);
  });

  it('keeps room for both sizes while one may come back', () => {
    const size = { cpuMillis: 2000, memoryBytes: GiB / 2, diskBytes: 20 * GiB };
    expect(largerSize(postgresql, size)).toEqual({
      cpuMillis: 2000,
      memoryBytes: GiB,
      diskBytes: 20 * GiB,
    });
    expect(sameSize(postgresql, sizeOf(postgresql))).toBe(true);
    expect(sameSize(postgresql, { ...postgresql, diskBytes: 1 })).toBe(false);
    // The disk is no limit of its container.
    expect(sameLimits(postgresql, { ...postgresql, diskBytes: 1 })).toBe(true);
    expect(sameLimits(postgresql, { ...postgresql, cpuMillis: 1 })).toBe(false);
    expect(sameLimits(postgresql, { ...postgresql, memoryBytes: 1 })).toBe(false);
  });
});

describe('the newer image of a database (ADR 0038)', () => {
  const digest = (letter: string) => `@sha256:${letter.repeat(64)}`;
  const runs = (major: string, image: string) =>
    newerImage({ engine: 'postgresql', major, image })?.replace(/@.*/, '');

  it('is the one of the catalogue for its major, when that one is later', () => {
    expect(runs('18', `postgres:18.6-trixie${digest('a')}`)).toMatch(/^postgres:18\.\d+-trixie$/);
    expect(runs('16', `postgres:16.9-trixie${digest('a')}`)).toMatch(/^postgres:16\.\d+-trixie$/);
    // The same version, built again with the fixes of its base image.
    const { image } = newDatabase({ name: 'orders-db', engine: 'postgresql', major: '17' });
    expect(newerImage({ engine: 'postgresql', major: '17', image })).toBeNull();
    expect(
      newerImage({ engine: 'postgresql', major: '17', image: image.replace(/@.*/, digest('a')) }),
    ).toBe(image);
  });

  it('is none after a control plane went back to an older release, nor for a major it left', () => {
    expect(runs('18', `postgres:18.99-trixie${digest('a')}`)).toBeUndefined();
    expect(runs('15', `postgres:15.1-trixie${digest('a')}`)).toBeUndefined();
  });

  it('is named by its version', () => {
    expect(imageVersion(`postgres:18.7-trixie${digest('a')}`)).toBe('18.7');
    expect(imageVersion(`postgres${digest('a')}`)).toBeNull();
  });
});

describe('a new database', () => {
  it('takes the newest major and the defaults of the ADR', () => {
    expect(newDatabase({ name: 'billing-db', engine: 'postgresql' })).toEqual({
      name: 'billing-db',
      engine: 'postgresql',
      major: '18',
      image: expect.stringMatching(/^postgres:18\..*@sha256:[0-9a-f]{64}$/) as string,
      cpuMillis: 1000,
      memoryBytes: GiB,
      diskBytes: 10 * GiB,
    });
    expect(newDatabase({ name: 'old', engine: 'postgresql', major: '16' }).image).toMatch(
      /^postgres:16\./,
    );
    for (const name of ['localhost-db', 'skills', 'ask-db'])
      expect(newDatabase({ name, engine: 'postgresql' }).name).toBe(name);
    expect(newDatabase({ name: 'shop-db', engine: 'mysql' })).toMatchObject({
      major: '9.7',
      image: expect.stringMatching(/^mysql:9\.7\./) as string,
    });
  });

  it('has the least memory its engine runs with', () => {
    const created = (engine: string, memoryBytes: number) => () =>
      newDatabase({ name: 'shop-db', engine, memoryBytes });
    expect(created('mariadb', 2 ** 28)().memoryBytes).toBe(2 ** 28);
    expect(created('mysql', 2 ** 29)().memoryBytes).toBe(2 ** 29);
    expect(created('mysql', 2 ** 28)).toThrow(
      'memoryBytes is a whole number from 536870912 to 1099511627776 for MySQL.',
    );
  });

  it.each([
    [{ name: 'Billing' }, 'invalid_database_name'],
    [{ name: 'db; DROP' }, 'invalid_database_name'],
    [{ name: 'ab' }, 'invalid_database_name'],
    [{ name: 'localhost' }, 'invalid_database_name'],
    [{ name: 'sk-db' }, 'invalid_database_name'],
    [{ engine: 'cassandra' }, 'invalid_database_engine'],
    [{ major: '15' }, 'invalid_database_version'],
    [{ engine: 'mysql', major: '18' }, 'invalid_database_version'],
    [{ engine: 'mysql', major: '9.8' }, 'invalid_database_version'],
    [{ cpuMillis: 99 }, 'invalid_database_size'],
    [{ memoryBytes: 2 ** 27 }, 'invalid_database_size'],
    [{ memoryBytes: GiB + 0.5 }, 'invalid_database_size'],
    [{ diskBytes: 2 ** 60 }, 'invalid_database_size'],
    [{ engine: 'redis', memoryBytes: GiB / 4 }, 'invalid_database_size'],
    [{ engine: 'redis', diskBytes: GiB }, 'invalid_database_size'],
    [{ engine: 'redis', memoryBytes: 16 * GiB, diskBytes: 21 * GiB }, 'invalid_database_size'],
    [{ engine: 'mongodb', memoryBytes: GiB - 1 }, 'invalid_database_size'],
    [{ engine: 'mongodb', diskBytes: 5 * GiB - 1 }, 'invalid_database_size'],
  ])('refuses %j', (change, code) => {
    const refused = () => newDatabase({ name: 'billing-db', engine: 'postgresql', ...change });
    expect(refused).toThrow(expect.objectContaining({ code }) as Error);
  });

  it('gives Redis the disk that its memory calls for, when nobody chose one', () => {
    const redis = (request: object) =>
      newDatabase({ name: 'cache-db', engine: 'redis', ...request });
    expect(redis({})).toMatchObject({ major: '8.2', memoryBytes: GiB, diskBytes: 10 * GiB });
    const least = Math.ceil(1.32 * 16 * GiB);
    expect(redis({ memoryBytes: 16 * GiB }).diskBytes).toBe(least);
    expect(redis({ memoryBytes: 16 * GiB, diskBytes: least }).diskBytes).toBe(least);
    expect(() => redis({ memoryBytes: 16 * GiB, diskBytes: least - 1 })).toThrow(
      new RegExp(`at least ${String(least)}`),
    );
  });

  it('has a password of letters and digits that keeps its 32 random bytes', () => {
    const written = (byte: number) => newPassword(new Uint8Array(32).fill(byte)).expose();
    expect(written(0)).toBe('0'.repeat(43));
    for (const byte of [0, 1, 0x7f, 0xff]) expect(written(byte)).toMatch(/^[0-9A-Za-z]{43}$/);
    // Read back from base 62, the largest value is whole.
    const digits = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
    let value = 0n;
    for (const digit of written(0xff)) value = value * 62n + BigInt(digits.indexOf(digit));
    expect(value).toBe(2n ** 256n - 1n);
    expect(String(newPassword(new Uint8Array(32).fill(7)))).not.toMatch(/[0-9A-Za-z]{43}/);
  });

  it('replaces its login with one of another name, whose sessions end with it', () => {
    const next = (...used: string[]) => nextLogin('postgresql', used);
    expect(next('app')).toBe('app_2');
    expect(next('app_2')).toBe('app');
    // Two are left of a rotation that did not finish.
    expect(next('app', 'app_2')).toBe('app_3');
  });

  it('keeps its login where the engine takes two passwords for one', () => {
    for (const engine of ['mysql', 'mariadb'])
      expect(nextLogin(engine, ['app', 'app'])).toBe('app');
  });

  it('is connected to with one URL, which nothing shows', () => {
    const login = { name: 'app', password: new Secret('fixture') };
    const to = (engine: string) =>
      connectionString({ name: 'billing-db', engine }, 'production.shop.internal', login);
    const url = to('postgresql');
    expect(url.expose()).toBe(
      'postgresql://app:fixture@billing-db.production.shop.internal:5432/app',
    );
    expect(`${String(url)} ${JSON.stringify({ url })}`).not.toContain('fixture');
    for (const engine of ['mysql', 'mariadb'])
      expect(to(engine).expose()).toBe(
        'mysql://app:fixture@billing-db.production.shop.internal:3306/app',
      );
    // Its databases have numbers.
    expect(to('redis').expose()).toBe(
      'redis://app:fixture@billing-db.production.shop.internal:6379/0',
    );
    // Its set has an address inside the container alone.
    expect(to('mongodb').expose()).toBe(
      'mongodb://app:fixture@billing-db.production.shop.internal:27017/app?directConnection=true',
    );
  });

  it('has a container named after it, unlike any replica', () => {
    const id = '0190f5a8-7b1c-7e2d-8f3a-0123456789ab';
    const name = databaseContainer({ id, name: 'a'.repeat(40) });
    expect(name).toBe(`sk-${'a'.repeat(24)}-0123456789ab-db`);
    expect(name).toMatch(/^sk-[a-z0-9-]{1,60}$/);
  });
});

it('runs only where the agent knows databases', () => {
  for (const version of ['0.1.0-beta.4', '0.1.0-rc.1', '0.1.0', '1.0.0', 'dev'])
    expect(runsDatabases(version), version).toBe(true);
  for (const version of ['0.1.0-beta.3', '0.1.0-alpha.8', undefined, '', 'latest', 7])
    expect(runsDatabases(version), String(version)).toBe(false);
});
