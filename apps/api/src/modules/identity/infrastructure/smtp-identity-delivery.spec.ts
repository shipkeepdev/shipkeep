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

  /** What was handed to the mail library. */
  const message = () =>
    transport.send.mock.calls[0]?.[0] as {
      from: string;
      to: string;
      subject: string;
      text: string;
      'message-id': string;
      attachment?: {
        data: string;
        alternative: boolean;
        related: { name: string; type: string; data: string; headers: Record<string, string> }[];
      };
    };

  it.each([
    ['verify', 'verify your email', 'Verify your email', '/verify-email', 'sea.jpg'],
    ['reset', 'reset your password', 'Reset your password', '/reset-password', 'keys.jpg'],
  ] as const)(
    'sends the %s code as text, and as a page that travels with its images',
    async (purpose, subject, operation, path, image) => {
      vi.setSystemTime('2026-12-24T21:00:00Z');
      transport.send.mockResolvedValue({});
      const token = issueToken();
      const code = token.expose();
      await new SmtpIdentityDelivery(config).deliver({
        email: 'person@example.com',
        purpose,
        token,
        expiresAt: new Date('2026-12-24T21:30:00Z'),
      });
      const sent = message();
      const url = new URL(path, config.get('API_PUBLIC_URL')).href;
      expect(sent.from).toBe('Shipkeep <mail@example.com>');
      expect(sent.subject).toBe(`Shipkeep: ${subject}`);
      expect(sent.text).toBe(
        `${operation} in Shipkeep.\n\nOpen ${url} and paste this code:\n\n${code}\n\nThis code expires at 2026-12-24T21:30:00.000Z.\nIf you did not request this, you can ignore this email.`,
      );
      expect(sent['message-id']).not.toContain(code);
      const page = sent.attachment;
      expect(page?.alternative).toBe(true);
      expect(page?.data).toContain(`href="${url}"`);
      expect(page?.data).toContain(`>${code}</td>`);
      expect(page?.data).toContain('expires in 30 minutes');
      const images = page?.related ?? [];
      expect(images.map(({ name }) => name)).toEqual(expect.arrayContaining(['logo.png', image]));
      for (const { name, type, data, headers } of images) {
        expect(type).toBe(name.endsWith('.jpg') ? 'image/jpeg' : 'image/png');
        expect(headers).toEqual({ 'content-id': `<${name}@shipkeep>` });
        expect(page?.data).toContain(`src="cid:${name}@shipkeep"`);
        expect(Buffer.from(data, 'base64').length).toBeGreaterThan(200);
      }
    },
  );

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
    const sent = message();
    expect(sent.to).toBe('owner@example.com');
    expect(sent.subject).toBe('Shipkeep: your account is suspended');
    expect(sent.text).toContain('Reason: terms.');
    for (const words of [sent.text, sent.attachment?.data]) {
      expect(words).toContain('atelier, nord');
      expect(words).not.toMatch(/https?:|href=/);
    }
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

  it('sends the other notices as text only', async () => {
    transport.send.mockResolvedValue({});
    await new SmtpIdentityDelivery(config).deliver({
      email: 'owner@example.com',
      purpose: 'notice',
      notice: { kind: 'account_unsuspended' },
      expiresAt: new Date(Date.now() + 3600000),
    });
    expect(message().attachment).toBeUndefined();
    expect(message().text).toContain('You can sign in again');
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
