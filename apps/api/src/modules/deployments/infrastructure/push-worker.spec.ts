import { describe, expect, it } from 'vitest';

import type { JobQueue } from '../../../platform/jobs/job-queue';
import type { LegalAcceptances } from '../../legal/application/legal-acceptances';
import type { PushDeployments } from '../application/push-deployments';

import { pushJob, PushWorker } from './push-worker';

const job = {
  organizationId: '0190f5a8-7b1c-7e2d-8f3a-0000000000aa',
  installationId: 31,
  repositoryId: 901,
  branch: 'main',
  commit: 'a'.repeat(40),
  pusher: 'octocat',
};

describe('the push queue job', () => {
  it('reads back what the webhook queued, with what a retry adds', () => {
    expect(pushJob(job)).toEqual(job);
    expect(pushJob({ ...job, pusher: null })).toEqual({ ...job, pusher: null });
    const retry = { ...job, only: ['0190f5a8-7b1c-7e2d-8f3a-0000000000bb'], attempt: 3 };
    expect(pushJob(retry)).toEqual(retry);
    const page = { ...job, after: '0190f5a8-7b1c-7e2d-8f3a-0000000000bb' };
    expect(pushJob(page)).toEqual(page);
  });

  it('refuses a payload this queue never sends: it crossed the database', () => {
    for (const other of [
      { ...job, organizationId: 'acme' },
      { ...job, installationId: 0 },
      { ...job, repositoryId: '901' },
      { ...job, branch: '../main' },
      { ...job, branch: 'a..b' },
      { ...job, commit: 'main' },
      { ...job, pusher: 'not a login' },
      { ...job, only: ['not-a-uuid'] },
      { ...job, only: Array.from({ length: 21 }, () => job.organizationId) },
      { ...job, attempt: 'one' },
      { ...job, after: 'not-a-uuid' },
      { ...job, after: job.organizationId, only: [job.organizationId] },
      null,
      'job',
    ])
      expect(pushJob(other), JSON.stringify(other)).toBeUndefined();
  });
});

/** An organization that accepted the current DPA, or an installation that asks none. */
const accepted = {
  organizationAccepted: () => Promise.resolve(true),
} as unknown as LegalAcceptances;

describe('the push worker', () => {
  it('tries busy applications again a minute later, then gives up on them, audited', async () => {
    const busy = '0190f5a8-7b1c-7e2d-8f3a-0000000000bb';
    const sent: unknown[] = [];
    const givenUp: unknown[] = [];
    const jobs = {
      send: (_queue: string, data: unknown, options: unknown) => {
        sent.push([data, options]);
        return Promise.resolve(null);
      },
    } as unknown as JobQueue;
    const page: { next?: string } = {};
    const pushes = {
      handle: () =>
        Promise.resolve(page.next ? { again: [busy], next: page.next } : { again: [busy] }),
      gaveUp: (_push: unknown, ids: unknown) => {
        givenUp.push(ids);
        return Promise.resolve();
      },
    } as unknown as PushDeployments;
    const worker = new PushWorker(jobs, pushes, accepted);
    await worker.handle({ ...job, attempt: 3 });
    expect(sent).toEqual([[{ ...job, only: [busy], attempt: 4 }, { startAfter: 60 }]]);
    expect(givenUp).toEqual([]);
    await worker.handle({ ...job, only: [busy], attempt: 29 });
    expect(sent).toHaveLength(1);
    expect(givenUp).toEqual([[busy]]);
    // A full page: the next one is sent at once, from the push alone.
    page.next = '0190f5a8-7b1c-7e2d-8f3a-0000000000cc';
    await worker.handle(job);
    expect(sent.slice(1)).toEqual([
      [{ ...job, after: page.next }, undefined],
      [{ ...job, only: [busy], attempt: 1 }, { startAfter: 60 }],
    ]);
  });

  it('deploys nothing for an organization whose DPA waits, queued or retried (#711)', async () => {
    const sent: unknown[] = [];
    const handled: unknown[] = [];
    const jobs = {
      send: (_queue: string, data: unknown) => {
        sent.push(data);
        return Promise.resolve(null);
      },
    } as unknown as JobQueue;
    const pushes = {
      handle: (push: unknown) => {
        handled.push(push);
        return Promise.resolve({ again: [] });
      },
    } as unknown as PushDeployments;
    const asked: string[] = [];
    const waiting = {
      organizationAccepted: (organizationId: string) => {
        asked.push(organizationId);
        return Promise.resolve(false);
      },
    } as unknown as LegalAcceptances;
    const worker = new PushWorker(jobs, pushes, waiting);
    const busy = '0190f5a8-7b1c-7e2d-8f3a-0000000000bb';
    // A push queued before the hold, a later page of one, and a retry: none deploys, none returns.
    for (const queued of [job, { ...job, after: busy }, { ...job, only: [busy], attempt: 2 }])
      await worker.handle(queued);
    expect(handled).toEqual([]);
    expect(sent).toEqual([]);
    expect(asked).toEqual([job.organizationId, job.organizationId, job.organizationId]);
    // Accepted: the next push deploys.
    await new PushWorker(jobs, pushes, accepted).handle(job);
    expect(handled).toHaveLength(1);
  });
});
