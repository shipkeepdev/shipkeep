import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';

import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { SMTPClient } from 'emailjs';

import { AppConfig } from '../../../platform/config/app-config';
import { isSuspensionReason } from '@shipkeep/domain';

import type { OperatorNotice } from '../application/identity-ports';
import { normalizeEmail, TOKEN_PATTERN } from '../domain/identity-policy';

import { codePage, contentId, MAIL_IMAGES, type MailPage, suspendedPage } from './mail-pages';
import type { IdentityDelivery, IdentityMessage } from './private-identity-mail';

/** Implicit TLS only: certificate chain and hostname verification cannot be disabled. */
@Injectable()
export class SmtpIdentityDelivery implements IdentityDelivery {
  /** Read at start, whether email is set or not: a build that forgot them never runs. */
  private readonly images = new Map(
    MAIL_IMAGES.map((name) => [
      name,
      readFileSync(join(__dirname, 'mail-images', name)).toString('base64'),
    ]),
  );

  constructor(private readonly config: AppConfig) {}

  async deliver(input: IdentityMessage): Promise<void> {
    let client: SMTPClient | undefined;
    let deadline: NodeJS.Timeout | undefined;
    try {
      const host = this.config.get('SMTP_HOST');
      const from = this.config.get('SMTP_FROM');
      if (!host || !from) throw new Error('SMTP is not configured');
      const recipient = normalizeEmail(input.email);
      const message = input.purpose === 'notice' ? noticeText(input.notice) : undefined;
      if (
        input.purpose === 'notice'
          ? !message
          : !TOKEN_PATTERN.test(input.token.expose()) ||
            !['verify', 'reset'].includes(input.purpose)
      )
        throw new Error('invalid mail input');
      if (input.expiresAt.getTime() <= Date.now()) return;
      let ca: Buffer | undefined;
      const caFile = this.config.get('SMTP_CA_FILE');
      if (caFile) {
        const info = await stat(caFile);
        if (!info.isFile() || info.size > 1024 * 1024) throw new Error('invalid CA bundle');
        ca = await readFile(caFile);
      }
      client = new SMTPClient({
        host,
        port: this.config.get('SMTP_PORT'),
        timeout: 10000,
        ssl: {
          rejectUnauthorized: true,
          minVersion: 'TLSv1.2',
          ...(isIP(host) ? {} : { servername: host }),
          ...(ca ? { ca } : {}),
        },
        tls: false,
        user: this.config.get('SMTP_USER'),
        password: this.config.get('SMTP_PASSWORD')?.expose(),
        authentication: ['PLAIN', 'LOGIN'],
        logger: () => {
          /* SMTP commands may contain credentials. */
        },
      });
      const timeout = new Promise<never>((_, reject) => {
        deadline = setTimeout(() => {
          reject(new Error('SMTP deadline exceeded'));
        }, 20000);
      });
      let mail: { subject: string; 'message-id': string; text: string };
      let page: MailPage | undefined;
      if (input.purpose === 'notice') {
        const host = new URL(this.config.get('API_PUBLIC_URL')).hostname;
        const digest = createHash('sha256')
          .update(JSON.stringify([recipient, input.notice, input.expiresAt.toISOString()]))
          .digest('hex');
        mail = {
          subject: `Shipkeep: ${message?.subject ?? ''}`,
          'message-id': `<${digest}@${host}>`,
          text: message?.text ?? '',
        };
        const { notice } = input;
        if (notice.kind === 'account_suspended') page = suspendedPage({ ...notice, recipient });
      } else {
        const url = new URL(
          input.purpose === 'verify' ? '/verify-email' : '/reset-password',
          this.config.get('API_PUBLIC_URL'),
        );
        const operation = input.purpose === 'verify' ? 'Verify your email' : 'Reset your password';
        const digest = createHash('sha256').update(input.token.expose()).digest('hex');
        mail = {
          subject: `Shipkeep: ${operation.toLowerCase()}`,
          'message-id': `<${digest}@${url.hostname}>`,
          text: `${operation} in Shipkeep.\n\nOpen ${url.href} and paste this code:\n\n${input.token.expose()}\n\nThis code expires at ${input.expiresAt.toISOString()}.\nIf you did not request this, you can ignore this email.`,
        };
        page = codePage({
          purpose: input.purpose,
          code: input.token.expose(),
          url: url.href,
          recipient,
          expiresAt: input.expiresAt,
          now: new Date(),
        });
      }
      await Promise.race([
        client.sendAsync({
          from: `${this.config.get('SMTP_FROM_NAME')} <${normalizeEmail(from)}>`,
          to: recipient,
          ...mail,
          ...(page ? { attachment: this.alternative(page) } : {}),
        }),
        timeout,
      ]);
    } catch {
      throw new ServiceUnavailableException('Identity email delivery failed.');
    } finally {
      if (deadline) clearTimeout(deadline);
      client?.smtp.close(true);
    }
  }

  /** The page, for clients that draw one, with its images inside the message. */
  private alternative({ html, images }: MailPage) {
    return {
      data: html,
      alternative: true,
      related: images.map((name) => ({
        data: this.images.get(name) ?? '',
        encoded: true,
        type: name.endsWith('.jpg') ? 'image/jpeg' : 'image/png',
        name,
        inline: true,
        headers: { 'content-id': `<${contentId(name)}>` },
      })),
    };
  }
}

const SLUG = /^[a-z][a-z0-9-]{0,39}$/;
const CONTACT = 'To ask about it, contact the operator of this Shipkeep installation.';

/**
 * The words of an operator's notice (ADR 0037, section 7): its reason code and the slugs of the
 * organizations, checked again here, and nothing the operator typed. Undefined for anything else.
 */
export function noticeText(notice: OperatorNotice): { subject: string; text: string } | undefined {
  const slugs = (values: readonly string[]) => values.every((value) => SLUG.test(value));
  switch (notice.kind) {
    case 'account_suspended':
      if (!isSuspensionReason(notice.reason) || !slugs(notice.organizations)) return undefined;
      return {
        subject: 'your account is suspended',
        text: [
          `The operator of this Shipkeep installation suspended your account. Reason: ${notice.reason}.`,
          'While it lasts, you cannot sign in, and your sessions and API tokens do not work. They work again once it ends.',
          ...(notice.organizations.length
            ? [
                `The organizations you alone own are suspended with it: ${notice.organizations.join(', ')}. Their applications keep running on their servers.`,
              ]
            : []),
          CONTACT,
        ].join('\n\n'),
      };
    case 'account_unsuspended':
      return {
        subject: 'your account is no longer suspended',
        text: [
          'The operator of this Shipkeep installation ended the suspension of your account. You can sign in again, and your sessions and API tokens work again.',
          CONTACT,
        ].join('\n\n'),
      };
    case 'organization_suspended':
      if (!isSuspensionReason(notice.reason) || !slugs([notice.organization])) return undefined;
      return {
        subject: `the organization ${notice.organization} is suspended`,
        text: [
          `The operator of this Shipkeep installation suspended the organization ${notice.organization}, which you own. Reason: ${notice.reason}.`,
          'Its applications keep running on their servers. While it lasts, its members can sign in, read, export and delete it, and nothing else: no deployment, build or change. Its queued deployments were cancelled.',
          CONTACT,
        ].join('\n\n'),
      };
    case 'organization_unsuspended':
      if (!slugs([notice.organization])) return undefined;
      return {
        subject: `the organization ${notice.organization} is no longer suspended`,
        text: [
          `The operator of this Shipkeep installation ended the suspension of the organization ${notice.organization}, which you own. It can deploy and change again.`,
          CONTACT,
        ].join('\n\n'),
      };
    default:
      return undefined;
  }
}
