import { ConfigService } from '@nestjs/config';

import { AppConfig } from '../../../platform/config/app-config';
import { parseConfig, type ParsedConfig } from '../../../platform/config/config.schema';

import { issueToken } from './identity-secrets';
import { noticeText, SmtpIdentityDelivery } from './smtp-identity-delivery';

const transport = vi.hoisted(() => ({ send: vi.fn(), close: vi.fn() }));
vi.mock('emailjs', () => ({
  SMTPClient: class {
    sendAsync = transport.send;
    smtp = { close: transport.close };
  },
}));

describe('SMTP delivery deadline and error boundary', () => {
  const config = new AppConfig(
    new ConfigService<ParsedConfig, true>(
      parseConfig({
        DATABASE_URL: 'postgresql://test:test@localhost/test',
        SHIPKEEP_KEK_FILE: '/unused/test/kek',
        SMTP_HOST: 'smtp.example.com',
        SMTP_FROM: 'mail@example.com',
      }),
    ),
  );
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('closes a stalled connection after the hard deadline', async () => {
    transport.send.mockImplementation(
      () =>
        new Promise(() => {
          /* Simulate a stalled server. */
        }),
    );
    const promise = new SmtpIdentityDelivery(config).deliver({
      email: 'person@example.com',
      purpose: 'verify',
      token: issueToken(),
      expiresAt: new Date(Date.now() + 3600000),
    });
    const rejected = expect(promise).rejects.toThrow('Identity email delivery failed.');
    await vi.advanceTimersByTimeAsync(20000);
    await rejected;
    expect(transport.close).toHaveBeenCalledWith(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('removes transport details from errors and always closes the connection', async () => {
    transport.send.mockRejectedValue(new Error('unsafe SMTP response with credentials'));
    await expect(
      new SmtpIdentityDelivery(config).deliver({
        email: 'person@example.com',
        purpose: 'reset',
        token: issueToken(),
        expiresAt: new Date(Date.now() + 3600000),
      }),
    ).rejects.toThrow('Identity email delivery failed.');
    expect(transport.close).toHaveBeenCalledWith(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sends an operator's notice with its reason code and slugs, and no link or code", async () => {
    transport.send.mockResolvedValue({});
    await new SmtpIdentityDelivery(config).deliver({
      email: 'Owner@Example.com',
      purpose: 'notice',
      notice: { kind: 'account_suspended', reason: 'terms', organizations: ['atelier', 'nord'] },
      expiresAt: new Date(Date.now() + 3600000),
    });
    expect(transport.send).toHaveBeenCalledTimes(1);
    const sent = transport.send.mock.calls[0]?.[0] as Record<string, string>;
    expect(sent['to']).toBe('owner@example.com');
    expect(sent['subject']).toBe('Shipkeep: your account is suspended');
    expect(sent['text']).toContain('Reason: terms.');
    expect(sent['text']).toContain('atelier, nord');
    expect(sent['text']).not.toMatch(/https?:/);
    expect(transport.close).toHaveBeenCalledWith(true);
  });

  it('refuses a notice whose reason or slug is not one the schema allows, and sends nothing', async () => {
    for (const notice of [
      { kind: 'account_suspended', reason: 'because I said so', organizations: [] },
      { kind: 'account_suspended', reason: 'abuse', organizations: ['Evil\nBcc: x@example.com'] },
      { kind: 'organization_suspended', reason: 'abuse', organization: 'a b' },
      { kind: 'organization_unsuspended', organization: 'x'.repeat(41) },
      { kind: 'something_else' },
    ]) {
      expect(noticeText(notice as never), JSON.stringify(notice)).toBeUndefined();
      await expect(
        new SmtpIdentityDelivery(config).deliver({
          email: 'owner@example.com',
          purpose: 'notice',
          notice: notice as never,
          expiresAt: new Date(Date.now() + 3600000),
        }),
      ).rejects.toThrow('Identity email delivery failed.');
    }
    expect(transport.send).not.toHaveBeenCalled();
  });

  it('has words for each notice', () => {
    expect(noticeText({ kind: 'account_unsuspended' })?.subject).toBe(
      'your account is no longer suspended',
    );
    expect(
      noticeText({ kind: 'organization_suspended', reason: 'legal', organization: 'nord' })?.text,
    ).toContain('suspended the organization nord, which you own. Reason: legal.');
    expect(noticeText({ kind: 'organization_unsuspended', organization: 'nord' })?.subject).toBe(
      'the organization nord is no longer suspended',
    );
  });
});
