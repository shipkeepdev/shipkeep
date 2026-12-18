import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { fromPrisma } from 'pg-boss';
import { v7 as uuidv7 } from 'uuid';

import { AppConfig } from '../../../platform/config/app-config';
import { EnvelopeService } from '../../../platform/crypto/envelope.service';
import { JobQueue } from '../../../platform/jobs/job-queue';
import { PrismaUnitOfWork } from '../../../platform/prisma/prisma-unit-of-work';
import type {
  IdentityMailer,
  OperatorNotice,
  OperatorNotices,
} from '../application/identity-ports';

export const IDENTITY_MAIL_QUEUE = 'identity-mail';
export const IDENTITY_DELIVERY = Symbol('IdentityDelivery');
/** An operator's notice (ADR 0037): no link and no token, only the reason code and slugs. */
export interface NoticeMessage {
  readonly email: string;
  readonly purpose: 'notice';
  readonly notice: OperatorNotice;
  readonly expiresAt: Date;
}
export type IdentityMessage = Parameters<IdentityMailer['send']>[0] | NoticeMessage;
export interface IdentityDelivery {
  deliver(input: IdentityMessage): Promise<void>;
}

/** A notice still undelivered after this long is dropped: it would no longer be news. */
const NOTICE_LIFETIME_MS = 7 * 86_400_000;

/** The database contains ciphertext, including for failed/retried jobs. */
@Injectable()
export class PrivateIdentityMail implements IdentityMailer, OperatorNotices {
  private initialized: Promise<void> | undefined;

  constructor(
    private readonly jobs: JobQueue,
    private readonly database: PrismaUnitOfWork,
    private readonly envelope: EnvelopeService,
    private readonly config: AppConfig,
  ) {}

  /** Mail leaves through SMTP only: without a host, nothing can be sent. */
  get enabled(): boolean {
    return Boolean(this.config.get('SMTP_HOST'));
  }

  initialize(): Promise<void> {
    this.initialized ??= this.jobs
      .createQueue(IDENTITY_MAIL_QUEUE, {
        retryLimit: 5,
        retryDelay: 15,
        retryBackoff: true,
        retryDelayMax: 120,
        expireInSeconds: 60,
        retentionSeconds: 86400,
        deleteAfterSeconds: 3600,
      })
      .catch(() => {
        this.initialized = undefined;
        throw new ServiceUnavailableException('Email delivery temporarily unavailable.');
      });
    return this.initialized;
  }

  send(input: Parameters<IdentityMailer['send']>[0]): Promise<void> {
    return this.enqueue({
      email: input.email,
      purpose: input.purpose,
      token: input.token.expose(),
      expiresAt: input.expiresAt.toISOString(),
    });
  }

  notify(email: string, notice: OperatorNotice): Promise<void> {
    return this.enqueue({
      email,
      purpose: 'notice',
      notice,
      expiresAt: new Date(Date.now() + NOTICE_LIFETIME_MS).toISOString(),
    });
  }

  private async enqueue(message: Record<string, unknown>): Promise<void> {
    await this.initialize();
    const id = uuidv7();
    const plaintext = Buffer.from(JSON.stringify(message));
    try {
      const ciphertext = await this.envelope.encryptFor(
        'identity:mail',
        `message:${id}`,
        plaintext,
      );
      // The upstream Prisma adapter binds pg-boss values as SQL parameters and joins the
      // current transaction. Queue name and schema are fixed, never request-controlled.
      const jobId = await this.jobs.send(
        IDENTITY_MAIL_QUEUE,
        { id, ciphertext: ciphertext.toString('base64') },
        { id, db: fromPrisma(this.database.client) },
      );
      if (!jobId) throw new Error('mail job was not created');
    } catch {
      throw new ServiceUnavailableException('Email delivery temporarily unavailable.');
    } finally {
      plaintext.fill(0);
    }
  }
}
