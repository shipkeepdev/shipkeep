import { describe, expect, it } from 'vitest';

import {
  overdue,
  tagDeletionIntent,
  tagDeletionResult,
  UNVERIFIED_AFTER_MS,
} from './external-operation';

const REPOSITORY = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa/0190f5a8-7b1c-7e2d-8f3a-0000000000ab';

describe('external operations (ADR 0036)', () => {
  it('reads back the tag deletion intents it writes', () => {
    expect(tagDeletionIntent({ repository: REPOSITORY, candidates: ['1', 'latest'] })).toEqual({
      repository: REPOSITORY,
      candidates: ['1', 'latest'],
    });
  });

  it('refuses a stored intent it would never write', () => {
    for (const value of [
      null,
      'text',
      { repository: REPOSITORY },
      { repository: '../../etc', candidates: [] },
      { repository: `${REPOSITORY}/../x`, candidates: [] },
      { repository: 'library/nginx', candidates: [] },
      { repository: REPOSITORY, candidates: ['ok', 'ok'] },
      { repository: REPOSITORY, candidates: ['../1'] },
      { repository: REPOSITORY, candidates: ['a;b'] },
      { repository: REPOSITORY, candidates: ['x'.repeat(129)] },
      { repository: REPOSITORY, candidates: [1] },
      { repository: REPOSITORY, candidates: Array.from({ length: 10_001 }, (_, i) => String(i)) },
    ])
      expect(tagDeletionIntent(value)).toBeUndefined();
  });

  it('reads back the results it writes, and refuses others', () => {
    const result = { deleted: ['1'], kept: ['2'], absent: ['3'], failed: ['4'] };
    expect(tagDeletionResult(result)).toEqual(result);
    for (const value of [
      null,
      { deleted: [], kept: [], absent: [] },
      { ...result, failed: ['bad tag'] },
      { ...result, deleted: 'all' },
    ])
      expect(tagDeletionResult(value)).toBeUndefined();
  });

  it('ends an operation unverified only once it has waited 7 days', () => {
    const createdAt = new Date('2026-12-17T00:00:00Z');
    expect(overdue({ createdAt }, new Date(createdAt.getTime() + UNVERIFIED_AFTER_MS - 1))).toBe(
      false,
    );
    expect(overdue({ createdAt }, new Date(createdAt.getTime() + UNVERIFIED_AFTER_MS))).toBe(true);
  });
});
