import type { StepOutcome } from '../../deployments/domain/pipeline';

import { assertDeletable, planDeletion } from './database-deletion';

const steps = (outcomes: Record<string, Partial<StepOutcome>>) =>
  new Map<string, StepOutcome>(
    Object.entries(outcomes).map(([step, outcome]) => [step, { state: 'succeeded', ...outcome }]),
  );

describe('the deletion of a database (ADR 0038, section 8)', () => {
  it('asks one step once the one before succeeded: a server does not keep their order', () => {
    const done: Record<string, Partial<StepOutcome>> = {};
    for (const step of ['stop', 'remove', 'erase'] as const) {
      expect(planDeletion(steps(done))).toEqual({ kind: 'ask', step });
      for (const state of ['queued', 'pending', 'running', 'compensating'] as const)
        expect(planDeletion(steps({ ...done, [step]: { state } }))).toEqual({ kind: 'wait' });
      done[step] = {};
    }
    expect(planDeletion(steps(done))).toEqual({ kind: 'gone' });
  });

  // What an agent could not do, it reports as compensated, with its cause.
  it.each([
    // The removal of the volume was not asked: nothing happened to it.
    [
      { stop: { state: 'expired' } },
      /^The data is still there\. Its container was not stopped: the server did not answer in time\. Delete the database again, or start it\.$/,
    ],
    [
      { stop: {}, remove: { state: 'compensated', reason: null } },
      /^The data is still there\. Its container was not removed\. Delete the database again, or start it\.$/,
    ],
    [
      { stop: {}, remove: {}, erase: { state: 'compensated', reason: 'volume_in_use' } },
      /^The data is still there\. Its volume was not deleted: a container on the server still uses the volume\./,
    ],
    // Docker answered with an error: what it did before is not known.
    [
      { stop: {}, remove: {}, erase: { state: 'compensated', reason: null } },
      /^The data may still be there\. Its volume was not deleted\. Delete the database again, or start it\.$/,
    ],
    // The server may have done it and lost its answer.
    [
      { stop: {}, remove: {}, erase: { state: 'expired' } },
      /^The server did not say in time whether the data is gone\. .* delete the database again\.$/,
    ],
  ] as const)('says what is left when it ends as %j', (outcomes, words) => {
    expect(planDeletion(steps(outcomes))).toEqual({
      kind: 'settle',
      failure: expect.stringMatching(words) as string,
    });
  });

  it('is refused while something uses the database, or its server is away', () => {
    const refusal = (overrides: Partial<Parameters<typeof assertDeletable>[0]>) => {
      try {
        assertDeletable({
          applications: [],
          copying: false,
          server: { name: 'edge-1', ready: true },
          ...overrides,
        });
        return undefined;
      } catch (error: unknown) {
        const { code, message, details } = error as Record<'code' | 'message' | 'details', unknown>;
        return { code, message, details };
      }
    };
    expect(refusal({})).toBeUndefined();
    const applications = [
      { id: '1', name: 'web' },
      { id: '2', name: 'api' },
    ];
    expect(refusal({ applications })).toEqual({
      code: 'database_in_use',
      message:
        'These applications use this database: web, api. Remove it from their configuration and deploy them, or stop them, then delete it.',
      details: { applications },
    });
    expect(refusal({ copying: true })).toMatchObject({ code: 'copy_running' });
    expect(refusal({ server: { name: 'edge-1', ready: false } })).toMatchObject({
      code: 'server_not_connected',
      message: expect.stringMatching(/edge-1 is not connected/) as string,
    });
    // Nothing is asked of a server that was removed: it needs no connection.
    expect(refusal({ server: undefined })).toBeUndefined();
  });
});
