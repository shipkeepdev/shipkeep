import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { describe, expect, it } from 'vitest';

import type { IdentityRequest } from '../../identity/interface/session-http';
import type { LogsQueries } from '../application/logs-queries';
import { LogsController, logsPeriod } from './logs.controller';
import { LogsQueryDto } from './logs.dto';

const now = new Date('2026-11-25T12:00:00Z');

async function invalid(query: Record<string, string>): Promise<string[]> {
  const errors = await validate(plainToInstance(LogsQueryDto, query));
  return errors.map((error) => error.property);
}

describe('the logs route', () => {
  it('searches the last hour by default', () => {
    expect(logsPeriod({}, now)).toEqual({ from: new Date('2026-11-25T11:00:00Z'), to: now });
  });

  it('refuses a period that ends before it starts, or lasts more than 30 days', () => {
    expect(() =>
      logsPeriod({ from: '2026-11-25T12:00:00Z', to: '2026-11-25T11:00:00Z' }, now),
    ).toThrow(BadRequestException);
    expect(() => logsPeriod({ from: '2026-10-25T11:59:59Z' }, now)).toThrow(BadRequestException);
    expect(logsPeriod({ from: '2026-10-26T12:00:00Z' }, now).from).toEqual(
      new Date('2026-10-26T12:00:00Z'),
    );
  });

  it('takes times with their offset only, and an order of newest or oldest', async () => {
    expect(
      await invalid({ from: '2026-11-25T11:00:00Z', to: '2026-11-25T12:00:00+01:00' }),
    ).toEqual([]);
    expect(await invalid({ from: '2026-11-25T11:00:00.123456789Z', order: 'oldest' })).toEqual([]);
    expect(await invalid({ from: '2026-11-25T11:00:00' })).toEqual(['from']);
    expect(await invalid({ to: '2026-11-25T11:00:00' })).toEqual(['to']);
    expect(await invalid({ order: 'random' })).toEqual(['order']);
  });

  it('takes a forward read cursor as a whole number, and nothing else (#666)', async () => {
    const from = '2026-11-25T11:00:00.123456789Z';
    for (const key of ['0', '400', '9007199254740991'])
      expect(await invalid({ from, order: 'oldest', key })).toEqual([]);
    for (const key of ['-1', '1.5', '01', '12345678901234567', 'x', '1e3; drop', '7) or (*', ''])
      expect(await invalid({ from, order: 'oldest', key })).toEqual(['key']);
  });

  it('refuses a cursor without the forward read it goes on from', async () => {
    const controller = new LogsController({} as LogsQueries);
    const request = {} as IdentityRequest;
    const application = {
      organizationId: '019d0000-0000-7000-8000-00000000000a',
      projectId: '019d0000-0000-7000-8000-00000000000b',
      environmentId: '019d0000-0000-7000-8000-00000000000c',
      applicationId: '019d0000-0000-7000-8000-0000000000a1',
    };
    // A `from` within the allowed period: only the cursor check can refuse these.
    const from = new Date(Date.now() - 60_000).toISOString();
    for (const query of [
      { key: '200' },
      { key: '200', from },
      { key: '200', order: 'oldest' as const },
    ])
      await expect(controller.applicationLogs(request, application, query)).rejects.toThrow(
        'key reads forward from from: it needs from and order=oldest.',
      );
    await expect(
      controller.buildOutput(
        request,
        { ...application, deploymentId: '019d0000-0000-7000-8000-0000000000d1' },
        { key: '200' },
      ),
    ).rejects.toThrow('key reads forward from from: it needs from.');
  });
});
