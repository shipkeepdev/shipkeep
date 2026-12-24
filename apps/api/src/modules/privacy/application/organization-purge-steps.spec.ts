import type { ObservabilityEraser } from '../../observability/application/ports';
import type { ClaimFence } from '../../operations/application/ports';
import type { ExternalOperation } from '../../operations/domain/external-operation';
import type { RegistryStorage } from '../../registries/application/ports';

import {
  LogsPurgeStep,
  MetricsPurgeStep,
  type PurgeStepIntent,
  RegistryPurgeStep,
} from './organization-purge-steps';

const ORG = '01900000-0000-7000-8000-00000000000a';
const OTHER = '01900000-0000-7000-8000-00000000000b';
const BEFORE = '01900000-0000-7000-8000-000000000009';
const NOW = new Date('2026-12-25T20:00:00Z');
const intent: PurgeStepIntent = { requestedAt: '2026-12-18T20:00:00.000Z' };
const fence = (inTime = true): ClaimFence => ({
  inTime: () => inTime,
  signal: new AbortController().signal,
});
function operation<R>(kind: ExternalOperation['kind']): ExternalOperation<PurgeStepIntent, R> {
  return {
    id: 'op',
    organizationId: ORG,
    kind,
    applicationId: null,
    intent,
    state: 'pending',
    result: null,
    attempts: 1,
    createdAt: NOW,
  };
}

/** A registry whose catalog answers pages of `page` names. */
function registry(held: Record<string, string[]>, page = 2) {
  const deleted: string[] = [];
  const asked: (string | undefined)[] = [];
  const storage: RegistryStorage = {
    repositories: (last, limit) => {
      asked.push(last);
      const names = Object.keys(held).sort();
      return Promise.resolve(
        names.filter((name) => last === undefined || name > last).slice(0, Math.min(limit, page)),
      );
    },
    tags: (repository) => Promise.resolve([...(held[repository] ?? [])]),
    deleteTag: (repository, tag) => {
      const tags = held[repository] ?? [];
      if (!tags.includes(tag)) return Promise.resolve(false);
      held[repository] = tags.filter((other) => other !== tag);
      deleted.push(`${repository}:${tag}`);
      return Promise.resolve(true);
    },
    manifest: () => Promise.resolve(undefined),
    keepTag: () => Promise.resolve('gone'),
  };
  return { storage, deleted, asked };
}

describe('RegistryPurgeStep', () => {
  it('deletes every tag of the organization’s repositories and no other', async () => {
    const held = {
      [`${BEFORE}/x`]: ['keep'],
      [`${ORG}/a`]: ['1', '2'],
      [`${ORG}/b`]: ['3'],
      [`${ORG}/c`]: [],
      [`${OTHER}/d`]: ['keep'],
    };
    const { storage, deleted, asked } = registry(held);
    const step = new RegistryPurgeStep(storage);
    await expect(step.apply(operation('organization_registry_purge'), fence())).resolves.toEqual({
      repositories: 3,
      tags: 3,
    });
    expect(deleted).toEqual([`${ORG}/a:1`, `${ORG}/a:2`, `${ORG}/b:3`]);
    // The catalog is read from the organization's id on, page after page, and no further.
    expect(asked).toEqual([ORG, `${ORG}/b`]);
    // A step that resumes finds what an earlier attempt deleted.
    await expect(step.apply(operation('organization_registry_purge'), fence())).resolves.toEqual({
      repositories: 3,
      tags: 0,
    });
  });

  it('starts nothing past its fence', async () => {
    const { storage, deleted } = registry({ [`${ORG}/a`]: ['1'] });
    await expect(
      new RegistryPurgeStep(storage).apply(operation('organization_registry_purge'), fence(false)),
    ).rejects.toThrow();
    expect(deleted).toEqual([]);
  });

  it.each([
    ['nothing', null],
    ['no time', {}],
    ['a time that is not ISO', { requestedAt: 'yesterday' }],
    ['a number', { requestedAt: 1 }],
  ])('refuses an intent with %s, and results that are not counts', (_, value) => {
    const step = new RegistryPurgeStep(registry({}).storage);
    expect(step.intent(value)).toBeUndefined();
    expect(step.intent(intent)).toEqual(intent);
    expect(step.result({ repositories: 1, tags: 2 })).toEqual({ repositories: 1, tags: 2 });
    for (const bad of [null, { repositories: -1, tags: 0 }, { repositories: 1.5, tags: 0 }, {}])
      expect(step.result(bad)).toBeUndefined();
  });

  it('audits its completion in the organization, by the system', () => {
    const step = new RegistryPurgeStep(registry({}).storage);
    const [event] = step.completed(
      operation('organization_registry_purge'),
      { repositories: 2, tags: 5 },
      NOW,
    );
    expect(event).toMatchObject({
      type: 'organization.purge_step_completed',
      organizationId: ORG,
      actor: { kind: 'system' },
      payload: { step: 'registry', repositories: 2, tags: 5 },
    });
  });
});

describe('metrics and logs steps', () => {
  const eraser = (logs: 'deleted' | 'running' | 'not_configured'): ObservabilityEraser => ({
    deleteMetrics: () => Promise.resolve('deleted'),
    deleteLogs: () => Promise.resolve(logs),
  });

  it('completes once the store deleted, or holds nothing to delete', async () => {
    await expect(
      new MetricsPurgeStep(eraser('deleted')).apply(
        operation('organization_metrics_purge'),
        fence(),
      ),
    ).resolves.toEqual({ outcome: 'deleted' });
    await expect(
      new LogsPurgeStep(eraser('not_configured')).apply(
        operation('organization_logs_purge'),
        fence(),
      ),
    ).resolves.toEqual({ outcome: 'not_configured' });
  });

  it('fails while the logs are still being deleted, to be taken up again', async () => {
    const step = new LogsPurgeStep(eraser('running'));
    expect(step.releaseOnFailure).toBe(true);
    await expect(step.apply(operation('organization_logs_purge'), fence())).rejects.toThrow(
      'still running',
    );
    expect(step.result({ outcome: 'running' })).toBeUndefined();
  });

  it('starts nothing past its fence', async () => {
    await expect(
      new MetricsPurgeStep(eraser('deleted')).apply(
        operation('organization_metrics_purge'),
        fence(false),
      ),
    ).rejects.toThrow();
  });
});
