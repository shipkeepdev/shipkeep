import { ConfigService } from '@nestjs/config';
import type { HttpAdapterHost } from '@nestjs/core';

import { AppConfig } from '../../platform/config/app-config';
import type { ParsedConfig } from '../../platform/config/config.schema';
import { IdentityModule, shouldDeliverMail } from './identity.module';
import type { IdentityMailWorker } from './infrastructure/identity-mail-worker';

describe('who delivers the queued mail', () => {
  const serving = { httpAdapter: {} } as unknown as HttpAdapterHost;
  const standalone = { httpAdapter: undefined } as unknown as HttpAdapterHost;

  it('is the control plane that serves requests, when SMTP is configured', () => {
    expect(shouldDeliverMail('smtp.example.com', serving)).toBe(true);
  });

  it('is nobody without SMTP (ADR 0020)', () => {
    expect(shouldDeliverMail(undefined, serving)).toBe(false);
    expect(shouldDeliverMail('', serving)).toBe(false);
  });

  it('is never the command line of the operator, which serves nothing', () => {
    expect(shouldDeliverMail('smtp.example.com', standalone)).toBe(false);
    expect(shouldDeliverMail(undefined, standalone)).toBe(false);
  });

  // The queue is in the database: a message sent on hold would be sent again after going back to the
  // copy (ADR 0028, section 3).
  it.each([
    [true, 0],
    [false, 1],
  ])('is nobody while a release is on hold (on hold: %s)', async (hold, starts) => {
    const start = vi.fn().mockResolvedValue(undefined);
    const config = new AppConfig(
      new ConfigService<ParsedConfig, true>({
        SHIPKEEP_HOLD: hold,
        SMTP_HOST: 'smtp.example.com',
      }),
    );
    await new IdentityModule(
      config,
      { start } as unknown as IdentityMailWorker,
      serving,
    ).onModuleInit();
    expect(start).toHaveBeenCalledTimes(starts);
  });
});
