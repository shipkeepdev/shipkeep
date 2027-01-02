import { Injectable, Logger } from '@nestjs/common';

import { JobQueue } from '../../../platform/jobs/job-queue';
import { AgentActions } from '../application/agent-actions';

export const ACTION_SECRETS_QUEUE = 'action-secrets';
/** Every day at 03:41 UTC, after the nightly backup; pg-boss runs it once across instances. */
const ACTION_SECRETS_CRON = '41 3 * * *';

/**
 * Takes out of the queue the secrets that finished actions still hold (SPEC section 9), every day
 * and once at start: the actions of a release that kept them lose theirs as soon as this one runs,
 * and so do those of a database restored from an archive of that time. Started by `main.ts`.
 */
@Injectable()
export class ActionSecretsWorker {
  private readonly logger = new Logger(ActionSecretsWorker.name);

  constructor(
    private readonly jobs: JobQueue,
    private readonly actions: AgentActions,
  ) {}

  async start(): Promise<void> {
    await this.jobs.createQueue(ACTION_SECRETS_QUEUE, {
      policy: 'singleton',
      retryLimit: 2,
      retryDelay: 600,
      expireInSeconds: 3600,
    });
    await this.jobs.schedule(ACTION_SECRETS_QUEUE, ACTION_SECRETS_CRON);
    await this.jobs.work(ACTION_SECRETS_QUEUE, { batchSize: 1 }, async () => {
      const done = await this.actions.forgetFinished();
      if (done.forgotten) this.logger.log(done, 'secrets of finished actions forgotten');
      if (done.unreadable || done.failed)
        this.logger.warn(
          done,
          'some finished actions may still hold a secret: read again tomorrow',
        );
    });
    await this.jobs.send(ACTION_SECRETS_QUEUE, {});
  }
}
