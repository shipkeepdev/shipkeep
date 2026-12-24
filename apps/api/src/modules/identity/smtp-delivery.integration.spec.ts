import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ConfigService } from '@nestjs/config';

import { AppConfig } from '../../platform/config/app-config';
import { parseConfig, type ParsedConfig } from '../../platform/config/config.schema';
import { smtpServer, type SmtpFixture } from '../../testing/smtp-server';

import { issueToken } from './infrastructure/identity-secrets';
import { SmtpIdentityDelivery } from './infrastructure/smtp-identity-delivery';

describe('SMTP delivery over verified TLS', () => {
  let smtp: SmtpFixture;
  let close: (() => Promise<void>) | undefined;
  const token = issueToken();
  const input = {
    email: 'person@example.com',
    purpose: 'verify' as const,
    token,
    expiresAt: new Date(Date.now() + 3600000),
  };

  beforeAll(async () => {
    smtp = await smtpServer();
    close = smtp.close;
  });
  afterAll(async () => {
    await close?.();
  });
  beforeEach(() => {
    smtp.messages.length = 0;
    smtp.commands.length = 0;
  });

  function delivery(overrides: Record<string, string | undefined> = {}) {
    return new SmtpIdentityDelivery(
      new AppConfig(
        new ConfigService<ParsedConfig, true>(
          parseConfig({
            DATABASE_URL: 'postgresql://test:test@localhost/test',
            SHIPKEEP_KEK_FILE: '/unused/test/kek',
            API_PUBLIC_URL: 'https://shipkeep.example.com',
            SMTP_HOST: 'localhost',
            SMTP_PORT: String(smtp.port),
            SMTP_FROM: 'notifications@example.com',
            SMTP_USER: 'fixture-user',
            SMTP_PASSWORD: 'fixture-password',
            SMTP_CA_FILE: smtp.caFile,
            ...overrides,
          }),
        ),
      ),
    );
  }

  it('delivers the code after TLS and keeps credentials out of navigation URLs', async () => {
    await delivery().deliver(input);
    expect(smtp.messages).toHaveLength(1);
    expect(smtp.messages[0]).toContain('https://shipkeep.example.com/verify-email');
    expect(smtp.messages[0]).toContain(token.expose());
    expect(smtp.messages[0]).not.toContain(`/verify-email?${token.expose()}`);
    expect(smtp.messages[0]).not.toContain(`/verify-email#${token.expose()}`);
    expect(smtp.commands.some((command) => command.startsWith('AUTH PLAIN '))).toBe(true);
    expect(smtp.commands).toContain('RCPT TO:<person@example.com>');
  });

  it('sends the words first, then the page with its images inside, from the name that was set', async () => {
    await delivery({ SMTP_FROM_NAME: 'Atelier Éclair' }).deliver(input);
    const mail = smtp.messages[0] ?? '';
    const types = [...mail.matchAll(/^content-type:\s*([^;\s]+)/gim)].map(([, type]) => type);
    // A client shows the last alternative it can draw: the plain text has to come before the page.
    expect(types.filter((type) => !type.startsWith('multipart/mixed'))).toEqual([
      'multipart/alternative',
      'text/plain',
      'multipart/related',
      'text/html',
      'image/png',
      'image/jpeg',
      'image/png',
      'image/png',
      'image/png',
      'image/jpeg',
    ]);
    // The picture arrives whole: what follows its headers decodes to the file.
    const picture = /content-id:\s*<sea\.jpg@shipkeep>[\s\S]*?\n\n([A-Za-z0-9+/=\n]+)/i.exec(
      mail,
    )?.[1];
    expect(Buffer.from(picture ?? '', 'base64')).toEqual(
      await readFile(join(__dirname, 'infrastructure/mail-images/sea.jpg')),
    );
    expect(mail).toMatch(new RegExp(`^${token.expose()}$`, 'm'));
    expect(mail).toMatch(/^from:.*<notifications@example\.com>$/im);
    expect(smtp.commands).toContain('mail FROM:<notifications@example.com>');
    // The address of the page is in the page, once decoded, and the code is not in it.
    const encoded = /content-type:\s*text\/html[\s\S]*?\n\n([A-Za-z0-9+/=\n]+)/i.exec(mail)?.[1];
    const page = Buffer.from(encoded ?? '', 'base64').toString('utf8');
    expect(page).toContain('href="https://shipkeep.example.com/verify-email"');
    expect(page).toContain('src="cid:logo.png@shipkeep"');
    expect(page.trimEnd().endsWith('</html>')).toBe(true);
  });

  it('rejects an untrusted certificate before authentication or message delivery', async () => {
    await expect(delivery({ SMTP_CA_FILE: undefined }).deliver(input)).rejects.toThrow(
      'Identity email delivery failed.',
    );
    expect(smtp.messages).toHaveLength(0);
    expect(smtp.commands.some((command) => command.startsWith('AUTH'))).toBe(false);
  });

  it('rejects a trusted certificate for the wrong hostname', async () => {
    await expect(delivery({ SMTP_HOST: '127.0.0.1' }).deliver(input)).rejects.toThrow(
      'Identity email delivery failed.',
    );
    expect(smtp.messages).toHaveLength(0);
    expect(smtp.commands.some((command) => command.startsWith('AUTH'))).toBe(false);
  });

  it('rejects header injection and skips expired credentials', async () => {
    await expect(
      delivery().deliver({ ...input, email: 'person@example.com\r\nBcc: attacker@example.com' }),
    ).rejects.toThrow('Identity email delivery failed.');
    await delivery().deliver({ ...input, expiresAt: new Date(0) });
    expect(smtp.messages).toHaveLength(0);
  });
});
