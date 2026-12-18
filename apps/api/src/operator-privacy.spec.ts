import { PassThrough, Writable } from 'node:stream';

import type { INestApplicationContext } from '@nestjs/common';
import { ConflictError, NotFoundError } from '@shipkeep/domain';

import { OperatorLimits } from './modules/operator/application/operator-limits';
import { OperatorPrivacy } from './modules/operator/application/operator-privacy';
import { BackupRecords } from './modules/privacy/application/backup-records';
import {
  needsPassword,
  operatorExitCode,
  OperatorUsageError,
  parseOperatorCommand,
  runOperatorCommand,
  USAGE,
} from './operator';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-000000000001';
const NODE = '0190f5a8-7b1c-7e2d-8f3a-0000000000a1';
const RUN = '0190f5a8-7b1c-7e2d-8f3a-0000000000b1';
const GIB = 1024 ** 3;

function refusal(argv: readonly string[]): unknown {
  try {
    return parseOperatorCommand(argv);
  } catch (error: unknown) {
    return error;
  }
}

describe('the export, deletion, limit and backup commands of ADR 0037, section 5', () => {
  it('reads each, none with a password', () => {
    const commands = [
      [
        ['account', 'export', '--email', 'person@example.com'],
        { action: 'account-export', email: 'person@example.com' },
      ],
      [
        ['account', 'delete', '--email', 'person@example.com', '--confirm', 'person@example.com'],
        { action: 'account-delete', email: 'person@example.com', immediately: false },
      ],
      [
        [
          'account',
          'delete',
          '--email',
          'person@example.com',
          '--confirm',
          'person@example.com',
          '--now',
        ],
        { action: 'account-delete', email: 'person@example.com', immediately: true },
      ],
      [
        ['account', 'limit', '--email', 'person@example.com', '--organizations', '5'],
        { action: 'account-limit', email: 'person@example.com', organizations: 5 },
      ],
      [
        ['account', 'limit', '--email', 'person@example.com', '--organizations', '0'],
        { action: 'account-limit', email: 'person@example.com', organizations: 0 },
      ],
      [
        ['account', 'limit', '--email', 'person@example.com', '--organizations', 'default'],
        { action: 'account-limit', email: 'person@example.com', organizations: 'default' },
      ],
      [['organization', 'export', '--id', ORG], { action: 'organization-export', id: ORG }],
      [
        ['organization', 'delete', '--id', ORG, '--confirm', 'atelier'],
        { action: 'organization-delete', id: ORG, confirm: 'atelier', immediately: false },
      ],
      [
        ['organization', 'delete', '--id', ORG, '--confirm', 'atelier-2', '--now'],
        { action: 'organization-delete', id: ORG, confirm: 'atelier-2', immediately: true },
      ],
      [
        ['organization', 'quota', '--id', ORG, '--servers', '5'],
        { action: 'organization-quota', id: ORG, quota: 'servers', value: 5 },
      ],
      [
        ['organization', 'quota', '--id', ORG, '--servers', '0'],
        { action: 'organization-quota', id: ORG, quota: 'servers', value: 0 },
      ],
      [
        ['organization', 'quota', '--id', ORG, '--registry', '5GiB'],
        { action: 'organization-quota', id: ORG, quota: 'registry', value: 5 * GIB },
      ],
      [
        ['organization', 'quota', '--id', ORG, '--registry', '1024'],
        { action: 'organization-quota', id: ORG, quota: 'registry', value: 1024 },
      ],
      [
        ['organization', 'quota', '--id', ORG, '--logs', '512MiB'],
        { action: 'organization-quota', id: ORG, quota: 'logs', value: 512 * 1024 ** 2 },
      ],
      [
        ['organization', 'quota', '--id', ORG, '--logs', '2TiB'],
        { action: 'organization-quota', id: ORG, quota: 'logs', value: 2 * 1024 ** 4 },
      ],
      [
        ['organization', 'quota', '--id', ORG, '--deployments', '30'],
        { action: 'organization-quota', id: ORG, quota: 'deployments', value: 30 },
      ],
      [
        ['organization', 'quota', '--id', ORG, '--api_requests', '1200'],
        { action: 'organization-quota', id: ORG, quota: 'api_requests', value: 1200 },
      ],
      [
        ['organization', 'quota', '--id', ORG, '--logs', 'default'],
        { action: 'organization-quota', id: ORG, quota: 'logs', value: 'default' },
      ],
      [['backup', 'started'], { action: 'backup-started' }],
      [['backup', 'succeeded', '--run', RUN], { action: 'backup-succeeded', run: RUN }],
    ] as const;
    for (const [argv, command] of commands) {
      const parsed = parseOperatorCommand(argv);
      expect(parsed, argv.join(' ')).toEqual(command);
      expect(needsPassword(parsed)).toBe(false);
    }
  });

  it('lists each in the usage, with what an export, a deletion and a quota take', () => {
    for (const line of [
      '  node main.js account export --email <address>',
      '  node main.js account delete --email <address> --confirm <address> [--now]',
      '  node main.js account limit --email <address> --organizations <n|default>',
      '  node main.js organization export --id <id>',
      '  node main.js organization delete --id <id> --confirm <slug> [--now]',
      '  node main.js organization quota --id <id> --<quota> <value|default>',
      '  node main.js backup started',
      '  node main.js backup succeeded --run <id>',
    ])
      expect(USAGE.split('\n')).toContain(line);
    expect(USAGE).toContain('servers, registry, logs, deployments, api_requests');
    expect(USAGE).toContain(
      'An export is written to standard output only when it is not a terminal',
    );
    expect(USAGE).toContain('--now at the next backup that succeeds');
  });

  it('refuses a deletion whose --confirm does not repeat the address exactly', () => {
    for (const confirm of [
      'other@example.com',
      'Person@example.com',
      'person@example.com ',
      'person@example.co',
      'x'.repeat(256),
    ]) {
      const error = refusal([
        'account',
        'delete',
        '--email',
        'person@example.com',
        '--confirm',
        confirm,
      ]);
      expect(error, confirm).toBeInstanceOf(OperatorUsageError);
      expect((error as Error).message).toBe('--confirm must repeat the address given to --email.');
      expect(operatorExitCode(error)).toBe(2);
    }
  });

  it('refuses a limit out of its bounds with them, never with what was typed', () => {
    for (const [argv, message] of [
      [
        ['account', 'limit', '--email', 'a@example.com', '--organizations', '1000001'],
        'The organizations an account owns are a whole number from 0 to 1000000, or default.',
      ],
      [
        ['account', 'limit', '--email', 'a@example.com', '--organizations', '-1'],
        'The organizations an account owns are a whole number from 0 to 1000000, or default.',
      ],
      [
        ['organization', 'quota', '--id', ORG, '--servers', '1000001'],
        'The servers quota is a whole number from 0 to 1000000, or default.',
      ],
      [
        ['organization', 'quota', '--id', ORG, '--api_requests', '0'],
        'The api_requests quota is a whole number from 1 to 1000000, or default.',
      ],
      [
        // A size whose bytes are past what a number holds exactly.
        ['organization', 'quota', '--id', ORG, '--registry', '9999999999999999TiB'],
        'The registry quota is a whole number from 0 to 9007199254740991, or default.',
      ],
      [
        // A unit only where the quota is a size.
        ['organization', 'quota', '--id', ORG, '--servers', '5GiB'],
        'The servers quota is a whole number from 0 to 1000000, or default.',
      ],
      [
        ['organization', 'quota', '--id', ORG, '--deployments', '1e3'],
        'The deployments quota is a whole number from 0 to 1000000, or default.',
      ],
      [
        ['organization', 'quota', '--id', ORG, '--logs', '05GiB'],
        'The logs quota is a whole number from 0 to 9007199254740991, or default.',
      ],
      [
        ['organization', 'quota', '--id', ORG, '--logs', '5 GiB'],
        'The logs quota is a whole number from 0 to 9007199254740991, or default.',
      ],
      [
        ['organization', 'quota', '--id', ORG, '--logs', '5gib'],
        'The logs quota is a whole number from 0 to 9007199254740991, or default.',
      ],
      [
        ['organization', 'quota', '--id', ORG, '--servers', 'Default'],
        'The servers quota is a whole number from 0 to 1000000, or default.',
      ],
      [
        ['organization', 'quota', '--id', ORG, '--servers', '3.5'],
        'The servers quota is a whole number from 0 to 1000000, or default.',
      ],
    ] as const) {
      const error = refusal(argv);
      expect(error, argv.join(' ')).toBeInstanceOf(OperatorUsageError);
      expect((error as Error).message).toBe(message);
      expect(operatorExitCode(error)).toBe(2);
    }
  });

  it('refuses anything malformed, oversized or unknown, without repeating it', () => {
    const hostile = 'x; rm -rf / $(id) `id` sk_test_fake_value';
    const email = 'person@example.com';
    for (const argv of [
      ['account', 'export'],
      ['account', 'export', '--email'],
      ['account', 'export', '--email', ''],
      ['account', 'export', '--email', 'x'.repeat(257)],
      ['account', 'export', '--email', `${email}\n--admin`],
      ['account', 'export', '--email', email, '--now'],
      ['account', 'export', '--email', email, '--format', 'csv'],
      ['account', 'export', '--id', ORG],
      ['account', 'delete', '--email', email],
      ['account', 'delete', '--email', email, '--now'],
      ['account', 'delete', '--confirm', email, '--email', email],
      ['account', 'delete', '--email', email, '--now', '--confirm', email],
      ['account', 'delete', '--email', email, '--confirm', email, '--now', '--now'],
      ['account', 'delete', '--email', email, '--confirm', email, '--now', 'yes'],
      ['account', 'delete', '--email', email, '--confirm', email, '--now=yes'],
      ['account', 'delete', '--email', email, '--confirm', email, '--force'],
      ['account', 'delete', '--email', email, '--confirm'],
      ['account', 'delete', '--email', email, '--confirm', email, '--password', 'x'],
      ['account', 'limit', '--email', email],
      ['account', 'limit', '--email', email, '--organizations'],
      ['account', 'limit', '--organizations', '3', '--email', email],
      ['account', 'limit', '--email', email, '--organizations', '3', '--organizations', '4'],
      ['account', 'limit', '--email', email, '--organizations', 'x'.repeat(17)],
      ['account', 'purge', '--email', email],
      ['organization', 'export'],
      ['organization', 'export', '--id', 'not-a-uuid'],
      ['organization', 'export', '--id', ORG.toUpperCase()],
      // A UUIDv4 is no organization's id.
      ['organization', 'export', '--id', '3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f'],
      ['organization', 'export', '--id', `${ORG}/../x`],
      ['organization', 'export', '--slug', 'atelier'],
      ['organization', 'export', '--id', ORG, '--now'],
      ['organization', 'delete', '--id', ORG],
      ['organization', 'delete', '--id', ORG, '--now'],
      ['organization', 'delete', '--id', ORG, '--confirm'],
      ['organization', 'delete', '--id', ORG, '--confirm', ''],
      ['organization', 'delete', '--id', ORG, '--confirm', 'Atelier'],
      ['organization', 'delete', '--id', ORG, '--confirm', '1atelier'],
      ['organization', 'delete', '--id', ORG, '--confirm', 'atelier '],
      ['organization', 'delete', '--id', ORG, '--confirm', 'atelier\n'],
      ['organization', 'delete', '--id', ORG, '--confirm', '../atelier'],
      ['organization', 'delete', '--id', ORG, '--confirm', 'a'.repeat(41)],
      ['organization', 'delete', '--id', ORG, '--confirm', hostile],
      ['organization', 'delete', '--id', ORG, '--confirm', '--now'],
      ['organization', 'delete', '--id', 'not-a-uuid', '--confirm', 'atelier'],
      ['organization', 'delete', '--confirm', 'atelier', '--id', ORG],
      ['organization', 'delete', '--id', ORG, '--confirm', 'atelier', '--now', '--now'],
      ['organization', 'delete', '--id', ORG, '--confirm', 'atelier', '--token', 'x'],
      ['organization', 'quota', '--id', ORG],
      ['organization', 'quota', '--id', ORG, '--servers'],
      ['organization', 'quota', '--id', ORG, '--servers', '3', '--logs', '1GiB'],
      ['organization', 'quota', '--id', ORG, '--logs', '1GiB', '--servers', '3'],
      ['organization', 'quota', '--id', ORG, '--servers', '3', '--servers', '4'],
      ['organization', 'quota', '--id', ORG, '--members', '3'],
      ['organization', 'quota', '--id', ORG, '--api-requests', '3'],
      ['organization', 'quota', '--id', ORG, '--organizations_owned', '3'],
      ['organization', 'quota', '--id', ORG, '--__proto__', '3'],
      ['organization', 'quota', '--id', ORG, '--servers', 'x'.repeat(25)],
      ['organization', 'quota', '--servers', '3', '--id', ORG],
      ['organization', 'quota', '--id', 'not-a-uuid', '--servers', '3'],
      ['backup', 'started', '--now'],
      ['backup', 'succeeded', 'extra'],
      // A success names its own run, and only it: never the oldest waiting, never another's.
      ['backup', 'succeeded'],
      ['backup', 'succeeded', '--run'],
      ['backup', 'succeeded', '--run', ''],
      ['backup', 'succeeded', '--run', RUN.toUpperCase()],
      ['backup', 'succeeded', '--run', `${RUN} `],
      ['backup', 'succeeded', '--run', RUN.slice(0, -1)],
      ['backup', 'succeeded', '--run', hostile],
      ['backup', 'succeeded', '--run', RUN, '--run', RUN],
      ['backup', 'succeeded', '--run', RUN, '--now'],
      ['backup', 'started', '--run', RUN],
      ['backup', 'failed'],
      ['backup', hostile],
    ]) {
      const error = refusal(argv);
      expect(error, JSON.stringify(argv)).toBeInstanceOf(OperatorUsageError);
      expect((error as Error).message).toBe(USAGE);
      expect(operatorExitCode(error)).toBe(2);
    }
    expect(USAGE).not.toContain('sk_test_fake');
  });
});

describe('what the export, deletion, limit and backup commands say', () => {
  function application(services: Map<unknown, unknown>): INestApplicationContext {
    return {
      get: (token: unknown) => services.get(token),
      close: () => Promise.resolve(),
    } as unknown as INestApplicationContext;
  }
  function lines(stream: PassThrough): string {
    const written: unknown = stream.read();
    return Buffer.isBuffer(written) ? written.toString() : '';
  }
  const run = async (
    services: Map<unknown, unknown>,
    command: Parameters<typeof runOperatorCommand>[1],
    output: Writable = new PassThrough(),
  ) => {
    const errors = new PassThrough();
    await runOperatorCommand(application(services), command, undefined, output, errors);
    return {
      said: output instanceof PassThrough ? lines(output) : '',
      errors: lines(errors),
    };
  };
  async function* pages(...texts: string[]): AsyncGenerator<string> {
    for (const text of texts) {
      await Promise.resolve();
      yield text;
    }
  }
  const terminal = (): PassThrough => Object.assign(new PassThrough(), { isTTY: true });

  it('writes an export page after page to its output, and says so on the other stream', async () => {
    const privacy = {
      exportAccount: vi.fn().mockResolvedValue({
        email: 'person@example.com',
        text: pages('{"format":"shipkeep.account-export"', ',"events":[]', '}\n'),
      }),
      exportOrganization: vi.fn().mockResolvedValue({
        slug: 'atelier',
        text: pages('{"type":"export"}\n', '{"type":"organization"}\n{"type":"member"}\n'),
      }),
    };
    const services = new Map<unknown, unknown>([[OperatorPrivacy, privacy]]);
    expect(await run(services, { action: 'account-export', email: 'Person@example.com' })).toEqual({
      said: '{"format":"shipkeep.account-export","events":[]}\n',
      errors: 'Account exported: person@example.com.\n',
    });
    expect(privacy.exportAccount).toHaveBeenCalledWith('Person@example.com');
    expect(await run(services, { action: 'organization-export', id: ORG })).toEqual({
      said: '{"type":"export"}\n{"type":"organization"}\n{"type":"member"}\n',
      errors: `Organization exported: atelier (${ORG}).\n`,
    });
    expect(privacy.exportOrganization).toHaveBeenCalledWith(ORG);
  });

  it('refuses to write an export to a terminal, before anything is recorded', async () => {
    const privacy = { exportAccount: vi.fn(), exportOrganization: vi.fn() };
    const services = new Map<unknown, unknown>([[OperatorPrivacy, privacy]]);
    for (const command of [
      { action: 'account-export', email: 'person@example.com' },
      { action: 'organization-export', id: ORG },
    ] as const) {
      const error = await run(services, command, terminal()).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(OperatorUsageError);
      expect((error as Error).message).toBe(
        'An export holds personal data: send it to a file, for the person who asked, not to a terminal.',
      );
      expect(operatorExitCode(error)).toBe(2);
    }
    expect(privacy.exportAccount).not.toHaveBeenCalled();
    expect(privacy.exportOrganization).not.toHaveBeenCalled();
  });

  it('fails an export whose output closed, rather than send it elsewhere', async () => {
    const closed = new Writable({
      write(_chunk, _encoding, done) {
        done(new Error('write EPIPE'));
      },
    });
    const privacy = {
      exportAccount: vi.fn().mockResolvedValue({
        email: 'person@example.com',
        text: pages('{"format":"shipkeep.account-export"}\n'),
      }),
    };
    const errors = new PassThrough();
    await expect(
      runOperatorCommand(
        application(new Map<unknown, unknown>([[OperatorPrivacy, privacy]])),
        { action: 'account-export', email: 'person@example.com' },
        undefined,
        closed,
        errors,
      ),
    ).rejects.toThrow('write EPIPE');
    expect(lines(errors)).toBe('');
  });

  it('says what a deletion did, and when its purge comes', async () => {
    const purgeAt = new Date('2026-12-25T20:00:00.000Z');
    const privacy = {
      deleteAccount: vi.fn().mockResolvedValue({ email: 'person@example.com', purgeAt }),
      deleteOrganization: vi
        .fn()
        .mockResolvedValueOnce({
          slug: 'atelier',
          purgeAt,
          servers: [{ id: NODE, name: 'edge-1' }],
        })
        .mockResolvedValueOnce({ slug: 'atelier', purgeAt, servers: [] }),
    };
    const services = new Map<unknown, unknown>([[OperatorPrivacy, privacy]]);
    expect(
      (
        await run(services, {
          action: 'account-delete',
          email: 'person@example.com',
          immediately: false,
        })
      ).said,
    ).toBe(
      'Account deletion requested: person@example.com. Its sessions, API tokens and links have ended. ' +
        'Its deletion can be cancelled until 2026-12-25T20:00:00.000Z; then it is purged, once a backup that began after this request has succeeded.\n',
    );
    expect(privacy.deleteAccount).toHaveBeenCalledWith('person@example.com', false);
    expect(
      (
        await run(services, {
          action: 'organization-delete',
          id: ORG,
          confirm: 'atelier',
          immediately: true,
        })
      ).said,
    ).toBe(
      `Organization deletion requested: atelier (${ORG}). Its queued deployments are cancelled, and only its owners can still read it. ` +
        `Servers removed: edge-1 (${NODE}); their applications keep running there. ` +
        'Its purge is due now: it runs within the hour after the next backup that succeeds, or within the hour on an installation where no backup ever succeeded.\n',
    );
    expect(privacy.deleteOrganization).toHaveBeenCalledWith(ORG, 'atelier', true);
    expect(
      (
        await run(services, {
          action: 'organization-delete',
          id: ORG,
          confirm: 'atelier',
          immediately: false,
        })
      ).said,
    ).not.toContain('Servers removed');
  });

  it('refuses a deletion the service refuses with exit status 1, and says nothing', async () => {
    const privacy = {
      deleteAccount: () => Promise.reject(new NotFoundError('Account')),
      deleteOrganization: () =>
        Promise.reject(
          new ConflictError(
            'confirmation_mismatch',
            "The slug given to --confirm is not this organization's: nothing was changed.",
          ),
        ),
    };
    const output = new PassThrough();
    for (const command of [
      { action: 'account-delete', email: 'nobody@example.com', immediately: true },
      { action: 'organization-delete', id: ORG, confirm: 'other', immediately: false },
    ] as const) {
      const error = await run(
        new Map<unknown, unknown>([[OperatorPrivacy, privacy]]),
        command,
        output,
      ).catch((caught: unknown) => caught);
      expect(operatorExitCode(error)).toBe(1);
    }
    expect(lines(output)).toBe('');
  });

  it('says the limit in force, whose it is, and the one it replaced', async () => {
    const limits = {
      limitAccount: vi
        .fn()
        .mockResolvedValueOnce({
          email: 'person@example.com',
          limit: 5,
          override: 5,
          previous: null,
        })
        .mockResolvedValueOnce({
          email: 'person@example.com',
          limit: null,
          override: null,
          previous: 5,
        }),
      setQuota: vi.fn().mockResolvedValue({
        slug: 'atelier',
        limit: 3,
        override: null,
        previous: 10,
      }),
    };
    const services = new Map<unknown, unknown>([[OperatorLimits, limits]]);
    expect(
      (
        await run(services, {
          action: 'account-limit',
          email: 'person@example.com',
          organizations: 5,
        })
      ).said,
    ).toBe("Organizations person@example.com may own: 5, its own (before: the installation's).\n");
    expect(limits.limitAccount).toHaveBeenCalledWith('person@example.com', 5);
    expect(
      (
        await run(services, {
          action: 'account-limit',
          email: 'person@example.com',
          organizations: 'default',
        })
      ).said,
    ).toBe(
      "Organizations person@example.com may own: unlimited, the installation's (before: 5).\n",
    );
    expect(
      (
        await run(services, {
          action: 'organization-quota',
          id: ORG,
          quota: 'servers',
          value: 'default',
        })
      ).said,
    ).toBe(`Quota servers of atelier (${ORG}): 3, the installation's (before: 10).\n`);
    expect(limits.setQuota).toHaveBeenCalledWith(ORG, 'servers', 'default');
  });

  it('records a backup run as the operator, then marks that run only', async () => {
    const startedAt = new Date('2026-12-18T02:10:00.000Z');
    const backups = {
      started: vi.fn().mockResolvedValue({ id: RUN, startedAt }),
      succeeded: vi.fn().mockResolvedValueOnce(startedAt).mockResolvedValueOnce(null),
    };
    const services = new Map<unknown, unknown>([[BackupRecords, backups]]);
    // The run's id, for backup.sh to mark that run, and no other, once its archive is stored.
    expect((await run(services, { action: 'backup-started' })).said).toBe(
      `Backup run ${RUN} started at 2026-12-18T02:10:00.000Z.\n`,
    );
    expect(backups.started).toHaveBeenCalledWith({ kind: 'operator' });
    expect((await run(services, { action: 'backup-succeeded', run: RUN })).said).toBe(
      `Backup run ${RUN} succeeded; it started at 2026-12-18T02:10:00.000Z.\n`,
    );
    expect(backups.succeeded).toHaveBeenCalledWith(RUN, { kind: 'operator' });
    // Unknown, older than a day, or marked already: nothing is marked.
    const error = await run(services, { action: 'backup-succeeded', run: RUN }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({
      code: 'backup_run_unknown',
      message:
        'No run of the last day with this id waits for its success: nothing was marked as succeeded.',
    });
    expect(operatorExitCode(error)).toBe(1);
  });
});
