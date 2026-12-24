import { PassThrough, Writable } from 'node:stream';

import type { INestApplicationContext } from '@nestjs/common';
import { NotFoundError } from '@shipkeep/domain';

import { OperatorReports } from './modules/operator/application/operator-reports';
import { OperatorSuspensions } from './modules/operator/application/operator-suspensions';
import {
  needsPassword,
  operatorExitCode,
  OperatorUsageError,
  parseOperatorCommand,
  runOperatorCommand,
  USAGE,
} from './operator';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-000000000001';
const REASONS = 'The reason is one of: abuse, terms, legal, request, security.';

function refusal(argv: readonly string[]): unknown {
  try {
    return parseOperatorCommand(argv);
  } catch (error: unknown) {
    return error;
  }
}

describe('the operator commands of ADR 0037, section 5', () => {
  it('reads suspensions, the usage report and the system audit, none with a password', () => {
    const commands = [
      [
        ['account', 'suspend', '--email', 'owner@example.com', '--reason', 'abuse'],
        { action: 'account-suspend', email: 'owner@example.com', reason: 'abuse' },
      ],
      [
        ['account', 'unsuspend', '--email', 'owner@example.com'],
        { action: 'account-unsuspend', email: 'owner@example.com' },
      ],
      [
        ['organization', 'suspend', '--id', ORG, '--reason', 'security'],
        { action: 'organization-suspend', id: ORG, reason: 'security' },
      ],
      [['organization', 'unsuspend', '--id', ORG], { action: 'organization-unsuspend', id: ORG }],
      [['usage', 'report'], { action: 'usage-report' }],
      [['usage', 'report', '--top', '20'], { action: 'usage-report', top: 20 }],
      [['journey', 'report'], { action: 'journey-report' }],
      [
        ['journey', 'report', '--since', '2026-12-01'],
        { action: 'journey-report', since: new Date('2026-12-01T00:00:00Z') },
      ],
      [['audit', 'system'], { action: 'audit-system' }],
      [
        ['audit', 'system', '--since', '2026-12-01'],
        { action: 'audit-system', since: new Date('2026-12-01T00:00:00Z') },
      ],
      [
        ['audit', 'system', '--since', '2026-12-18T21:30:00+01:00'],
        { action: 'audit-system', since: new Date('2026-12-18T20:30:00Z') },
      ],
      [
        ['audit', 'system', '--since', '2026-12-18T23:59:59.123Z'],
        { action: 'audit-system', since: new Date('2026-12-18T23:59:59.123Z') },
      ],
    ] as const;
    for (const [argv, command] of commands) {
      const parsed = parseOperatorCommand(argv);
      expect(parsed, argv.join(' ')).toEqual(command);
      expect(needsPassword(parsed)).toBe(false);
    }
    for (const reason of ['abuse', 'terms', 'legal', 'request', 'security'])
      expect(
        parseOperatorCommand([
          'account',
          'suspend',
          '--email',
          'a@example.com',
          '--reason',
          reason,
        ]),
      ).toMatchObject({ reason });
  });

  it('lists every command and the reasons in its usage', () => {
    for (const line of [
      '  node main.js account suspend --email <address> --reason <code>',
      '  node main.js account unsuspend --email <address>',
      '  node main.js organization suspend --id <id> --reason <code>',
      '  node main.js organization unsuspend --id <id>',
      '  node main.js usage report [--top <n>]',
      '  node main.js journey report [--since <time>]',
      '  node main.js audit system [--since <time>]',
      // The commands that were there keep their words.
      '  node main.js account create --email <address>',
      '  node main.js organization create --name <name> --slug <slug> --owner <address> [--id <uuidv7>]',
      '  node main.js server join-token --organization <id>',
    ])
      expect(USAGE.split('\n')).toContain(line);
    expect(USAGE).toContain('abuse, terms, legal, request, security');
  });

  it('refuses an unknown reason with the list of reasons, never with what was typed', () => {
    for (const reason of ['spam', 'Abuse', ' abuse', 'abuse; id', '__proto__', 'x'.repeat(16)]) {
      for (const argv of [
        ['account', 'suspend', '--email', 'owner@example.com', '--reason', reason],
        ['organization', 'suspend', '--id', ORG, '--reason', reason],
      ]) {
        const error = refusal(argv);
        expect(error, JSON.stringify(argv)).toBeInstanceOf(OperatorUsageError);
        expect((error as Error).message).toBe(REASONS);
        expect(operatorExitCode(error)).toBe(2);
      }
    }
  });

  it('refuses anything malformed, without repeating it', () => {
    const hostile = 'x; rm -rf / $(id) `id` sk_test_fake_value';
    for (const argv of [
      ['account', 'suspend'],
      ['account', 'suspend', '--email', 'owner@example.com'],
      ['account', 'suspend', '--reason', 'abuse', '--email', 'owner@example.com'],
      ['account', 'suspend', '--email', 'owner@example.com', '--reason'],
      ['account', 'suspend', '--email', '', '--reason', 'abuse'],
      ['account', 'suspend', '--email', `a@example.com\n--admin`, '--reason', 'abuse'],
      ['account', 'suspend', '--email', 'x'.repeat(300), '--reason', 'abuse'],
      ['account', 'suspend', '--email', 'a@example.com', '--reason', 'abuse', 'extra'],
      ['account', 'suspend', '--email', 'a@example.com', '--reason', 'abuse', '--reason', 'terms'],
      ['account', 'suspend', '--email', 'a@example.com', '--reason', 'x'.repeat(17)],
      ['account', 'unsuspend', '--email', 'a@example.com', '--reason', 'abuse'],
      ['account', 'unsuspend'],
      ['organization', 'suspend', '--id', 'not-a-uuid', '--reason', 'abuse'],
      ['organization', 'suspend', '--id', ORG.toUpperCase(), '--reason', 'abuse'],
      // A UUIDv4 is no organization's id.
      [
        'organization',
        'suspend',
        '--id',
        '3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
        '--reason',
        'abuse',
      ],
      ['organization', 'suspend', '--id', `${ORG}/../x`, '--reason', 'abuse'],
      ['organization', 'suspend', '--slug', 'atelier', '--reason', 'abuse'],
      ['organization', 'unsuspend', '--id', ORG, '--reason', 'abuse'],
      ['organization', 'unsuspend', '--id'],
      ['usage', 'report', '--top'],
      ['usage', 'report', '--top', '0'],
      ['usage', 'report', '--top', '-1'],
      ['usage', 'report', '--top', '07'],
      ['usage', 'report', '--top', '1e3'],
      ['usage', 'report', '--top', '100001'],
      ['usage', 'report', '--top', '9999999'],
      ['usage', 'report', '--all'],
      ['journey', 'report', '--since'],
      ['journey', 'report', '--since', 'yesterday'],
      ['journey', 'report', '--since', '2026-02-30'],
      ['journey', 'report', '--top', '5'],
      ['usage', 'report', '--top', '5', '--top', '6'],
      ['usage', hostile],
      ['audit', 'system', '--since'],
      ['audit', 'system', '--since', 'yesterday'],
      ['audit', 'system', '--since', '2026-02-30'],
      ['audit', 'system', '--since', '2026-13-01'],
      ['audit', 'system', '--since', '2026-12-18T25:00:00Z'],
      ['audit', 'system', '--since', '2026-12-18T24:00:00Z'],
      ['audit', 'system', '--since', '2026-12-18T23:60:00Z'],
      ['audit', 'system', '--since', '2026-12-18T23:59:60Z'],
      ['audit', 'system', '--since', '2026-12-18T20:00:00+24:00'],
      ['audit', 'system', '--since', '2026-12-18T20:00:00+01:60'],
      // Audit times are kept to the millisecond: a finer cutoff would be rounded, so it is refused.
      ['audit', 'system', '--since', '2026-12-18T20:00:00.1239Z'],
      ['audit', 'system', '--since', '2026-12-18T20:00:00.123999Z'],
      ['audit', 'system', '--since', '2026-12-18T20:00:00'],
      ['audit', 'system', '--since', '2026-12-18 20:00:00Z'],
      ['audit', 'system', '--since', '1734550000'],
      ['audit', 'system', '--organization', ORG],
      ['audit', 'organization', '--id', ORG],
      ['audit', hostile],
    ]) {
      const error = refusal(argv);
      expect(error, JSON.stringify(argv)).toBeInstanceOf(OperatorUsageError);
      expect((error as Error).message).toBe(USAGE);
    }
    expect(USAGE).not.toContain('sk_test_fake');
  });

  it('refuses a command line that names a password or a token', () => {
    for (const argv of [
      ['account', 'suspend', '--email', 'a@example.com', '--reason', 'abuse', '--password', 'x'],
      ['account', 'unsuspend', '--email', 'a@example.com', '--password', 'sk_test_fake_value'],
      ['account', 'unsuspend', '--email', 'a@example.com', '--token', 'sk_test_fake_value'],
      ['organization', 'suspend', '--id', ORG, '--reason', 'abuse', '--token', 'x'],
      ['usage', 'report', '--token', 'sk_test_fake_value'],
      ['audit', 'system', '--password', 'x'],
    ]) {
      const error = refusal(argv);
      expect(error, JSON.stringify(argv)).toBeInstanceOf(OperatorUsageError);
      expect((error as Error).message).toBe(USAGE);
    }
  });
});

describe('what they say', () => {
  function application(services: Map<unknown, unknown>): INestApplicationContext {
    return {
      get: (token: unknown) => services.get(token),
      close: () => Promise.resolve(),
    } as unknown as INestApplicationContext;
  }
  function lines(output: PassThrough): string {
    const written: unknown = output.read();
    return Buffer.isBuffer(written) ? written.toString() : '';
  }
  const run = async (
    services: Map<unknown, unknown>,
    command: Parameters<typeof runOperatorCommand>[1],
  ) => {
    const output = new PassThrough();
    const errors = new PassThrough();
    await runOperatorCommand(application(services), command, undefined, output, errors);
    return { said: lines(output), errors: lines(errors) };
  };

  it('says what each suspension did, with the organizations it took with it', async () => {
    const suspensions = {
      suspendAccount: vi.fn().mockResolvedValue({
        email: 'owner@example.com',
        organizations: [{ id: ORG, slug: 'atelier' }],
      }),
      unsuspendAccount: vi.fn().mockResolvedValue({
        email: 'owner@example.com',
        organizations: [
          { id: ORG, slug: 'atelier', suspended: false },
          { id: ORG, slug: 'nord', suspended: true },
        ],
      }),
      suspendOrganization: vi.fn().mockResolvedValue({ id: ORG, slug: 'atelier' }),
      unsuspendOrganization: vi
        .fn()
        .mockResolvedValueOnce({ id: ORG, slug: 'atelier', suspended: false })
        .mockResolvedValueOnce({ id: ORG, slug: 'atelier', suspended: true }),
    };
    const services = new Map<unknown, unknown>([[OperatorSuspensions, suspensions]]);
    expect(
      (
        await run(services, {
          action: 'account-suspend',
          email: 'Owner@example.com',
          reason: 'abuse',
        })
      ).said,
    ).toBe(
      `Account suspended: owner@example.com (abuse). Its sessions and API tokens are refused until it is unsuspended. Organizations suspended with it: atelier (${ORG}).\n`,
    );
    expect(suspensions.suspendAccount).toHaveBeenCalledWith('Owner@example.com', 'abuse');
    expect(
      (await run(services, { action: 'account-unsuspend', email: 'owner@example.com' })).said,
    ).toBe(
      `Account unsuspended: owner@example.com. Its sessions and API tokens work again. Organizations unsuspended with it: atelier (${ORG}). Still suspended on their own: nord (${ORG}).\n`,
    );
    expect(
      (await run(services, { action: 'organization-suspend', id: ORG, reason: 'terms' })).said,
    ).toBe(
      `Organization suspended: atelier (${ORG}) (terms). Its queued deployments are cancelled; what runs keeps running.\n`,
    );
    expect(suspensions.suspendOrganization).toHaveBeenCalledWith(ORG, 'terms');
    expect((await run(services, { action: 'organization-unsuspend', id: ORG })).said).toBe(
      `Organization unsuspended: atelier (${ORG}).\n`,
    );
    expect((await run(services, { action: 'organization-unsuspend', id: ORG })).said).toBe(
      `Organization atelier (${ORG}): its own suspension ended. It stays suspended with the account that alone owns it.\n`,
    );
  });

  it('refuses an unknown account or organization with exit status 1, and says nothing', async () => {
    const services = new Map<unknown, unknown>([
      [
        OperatorSuspensions,
        {
          suspendAccount: () => Promise.reject(new NotFoundError('Account')),
          suspendOrganization: () => Promise.reject(new NotFoundError('Organization')),
        },
      ],
    ]);
    const output = new PassThrough();
    for (const command of [
      { action: 'account-suspend', email: 'nobody@example.com', reason: 'abuse' },
      { action: 'organization-suspend', id: ORG, reason: 'abuse' },
    ] as const) {
      const error = await runOperatorCommand(
        application(services),
        command,
        undefined,
        output,
        new PassThrough(),
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(NotFoundError);
      expect(operatorExitCode(error)).toBe(1);
    }
    expect(lines(output)).toBe('');
  });

  it('prints the usage report as a header and one tab-separated line per organization', async () => {
    const usage = vi.fn().mockResolvedValue([
      {
        id: ORG,
        slug: 'atelier',
        suspension: null,
        servers: 2,
        registryBytes: null,
        logBytesToday: null,
        deployments24h: 9,
        quotas: null,
      },
    ]);
    const services = new Map<unknown, unknown>([[OperatorReports, { usage }]]);
    expect((await run(services, { action: 'usage-report', top: 5 })).said).toBe(
      'id\tslug\tsuspended\tservers\tregistry_bytes\tlog_bytes_today\tdeployments_24h\tquotas\n' +
        `${ORG}\tatelier\t-\t2\t-\t-\t9\t-\n`,
    );
    expect(usage).toHaveBeenCalledWith(5);
  });

  it('prints the journey of each organization, a header first', async () => {
    const createdAt = new Date('2026-12-24T10:00:00Z');
    const journeys = vi.fn().mockResolvedValue([
      {
        id: ORG,
        slug: 'atelier',
        createdAt,
        reached: { server_asked: new Date('2026-12-24T10:03:00Z') },
        failedDeployments: 0,
      },
    ]);
    const services = new Map<unknown, unknown>([[OperatorReports, { journeys }]]);
    expect((await run(services, { action: 'journey-report', since: createdAt })).said).toBe(
      'id\tslug\tcreated\tserver_asked\tserver_ready\tapplication\tdeployment\tonline\tfailed_deployments\n' +
        `${ORG}\tatelier\t2026-12-24T10:00:00.000Z\t3\t-\t-\t-\t-\t0\n`,
    );
    expect(journeys).toHaveBeenCalledWith(createdAt);
  });

  it('prints the system audit as JSON Lines, a line end in a value kept inside its line', async () => {
    const since = new Date('2026-12-01T00:00:00Z');
    const systemEvents = vi.fn(async function* () {
      await Promise.resolve();
      yield {
        id: '0190f5a8-7b1c-7e2d-8f3a-0000000000e1',
        createdAt: new Date('2026-12-18T20:00:00Z'),
        actorKind: 'operator',
        actorId: null,
        ip: null,
        action: 'identity.suspended',
        targetType: 'user',
        targetId: '0190f5a8-7b1c-7e2d-8f3a-0000000000f1',
        metadata: { reason: 'abuse', note: 'a\nb' },
      };
    });
    const services = new Map<unknown, unknown>([[OperatorReports, { systemEvents }]]);
    const said = (await run(services, { action: 'audit-system', since })).said;
    expect(systemEvents).toHaveBeenCalledWith(since);
    const written = said.split('\n');
    expect(written).toHaveLength(2);
    expect(JSON.parse(written[0] ?? '')).toEqual({
      id: '0190f5a8-7b1c-7e2d-8f3a-0000000000e1',
      createdAt: '2026-12-18T20:00:00.000Z',
      action: 'identity.suspended',
      actorKind: 'operator',
      actorId: null,
      ip: null,
      targetType: 'user',
      targetId: '0190f5a8-7b1c-7e2d-8f3a-0000000000f1',
      metadata: { reason: 'abuse', note: 'a\nb' },
    });
  });

  it('fails a report whose output closed, rather than send it elsewhere', async () => {
    const closed = new Writable({
      write(_chunk, _encoding, done) {
        done(new Error('write EPIPE'));
      },
    });
    const usage = vi.fn().mockResolvedValue([]);
    const errors = new PassThrough();
    await expect(
      runOperatorCommand(
        application(new Map<unknown, unknown>([[OperatorReports, { usage }]])),
        { action: 'usage-report' },
        undefined,
        closed,
        errors,
      ),
    ).rejects.toThrow('write EPIPE');
    expect(lines(errors)).toBe('');
  });
});
