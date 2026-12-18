import type { PurgeOutcome } from '../domain/privacy';

import type { PurgeStore } from './ports';
import { PurgeRunner } from './purge-runner';

const NOW = new Date('2026-12-25T20:00:00Z');

function runner(outcomes: Record<string, PurgeOutcome | Error>) {
  const asked: { now?: Date; limit?: number; purged: string[] } = { purged: [] };
  const store: PurgeStore = {
    dueAccounts: (now, limit) => {
      asked.now = now;
      asked.limit = limit;
      return Promise.resolve(Object.keys(outcomes));
    },
    purgeAccount: (id) => {
      asked.purged.push(id);
      const outcome = outcomes[id];
      return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
    },
  };
  return { purges: new PurgeRunner(store), asked };
}

describe('PurgeRunner', () => {
  it('purges every due account, at the clock given, in a bounded batch', async () => {
    const { purges, asked } = runner({ a: { purged: true }, b: { purged: true } });
    await expect(purges.run(() => NOW)).resolves.toEqual({ purged: 2, waiting: 0, failed: 0 });
    expect(asked).toEqual({ now: NOW, limit: 100, purged: ['a', 'b'] });
  });

  it('goes on past a purge that waits or fails, and counts each', async () => {
    const { purges, asked } = runner({
      a: new Error('connection to 10.0.0.1 refused, password=secret'),
      b: { purged: false, reason: 'account_sole_owner', organizations: ['o'] },
      c: { purged: true },
    });
    await expect(purges.run(() => NOW)).resolves.toEqual({ purged: 1, waiting: 1, failed: 1 });
    expect(asked.purged).toEqual(['a', 'b', 'c']);
  });
});
