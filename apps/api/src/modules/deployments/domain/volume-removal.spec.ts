import { refuseRemoval, type RemovalAsked, volumeRemoval } from './volume-removal';
import type { OwnedVolume } from './volumes';

const NOW = new Date('2026-12-19T12:00:00Z');
const asked = (overrides: Partial<RemovalAsked> = {}): RemovalAsked => ({
  askedAt: new Date('2026-12-19T11:59:00Z'),
  deadline: new Date('2026-12-19T12:04:00Z'),
  state: 'running',
  error: null,
  ...overrides,
});
const volume = (overrides: Partial<OwnedVolume> = {}): OwnedVolume => ({
  id: 'v1',
  name: 'uploads',
  dockerName: 'sk-vol-0123456789ab-uploads',
  sizeBytes: 5 * 2 ** 30,
  usedBytes: null,
  measuredAt: null,
  nodeId: 'n1',
  serverName: 'edge-1',
  serverRemoved: false,
  detachedAt: new Date(0),
  removal: null,
  madeAt: null,
  application: { id: 'a1', name: 'files' },
  database: null,
  project: { id: 'p1', name: 'shop' },
  environment: { id: 'e1', name: 'production' },
  backup: null,
  restore: null,
  ...overrides,
});

describe('the removal of a volume (ADR 0038, section 8)', () => {
  it('follows the action that was asked of the server', () => {
    const { askedAt } = asked();
    expect(volumeRemoval(null, NOW)).toBeNull();
    for (const state of ['queued', 'pending', 'running', 'compensating'] as const)
      expect(volumeRemoval(asked({ state }), NOW)).toEqual({
        state: 'requested',
        askedAt,
        reason: null,
      });
    expect(
      volumeRemoval(
        asked({
          state: 'compensated',
          error: 'a container on the server still uses the volume',
        }),
        NOW,
      ),
    ).toEqual({ state: 'failed', askedAt, reason: 'volume_in_use' });
  });

  it('ends at its deadline, although nothing marks the action of a server that is away', () => {
    expect(volumeRemoval(asked({ deadline: NOW, state: 'queued' }), NOW)).toEqual({
      state: 'failed',
      askedAt: asked().askedAt,
      reason: 'deadline_exceeded',
    });
    expect(volumeRemoval(asked({ state: 'expired' }), NOW)).toMatchObject({
      state: 'failed',
      reason: 'deadline_exceeded',
    });
  });

  it('is refused while something uses the volume, and says what to do first', () => {
    const refusal = (
      overrides: Partial<OwnedVolume>,
      server = { ready: true, copying: false, restoring: false },
    ) => {
      try {
        refuseRemoval(volume(overrides), server, NOW);
      } catch (error: unknown) {
        return error as { code: string; message: string };
      }
      return undefined;
    };
    expect(refusal({})).toBeUndefined();
    expect(refusal({ detachedAt: null })).toMatchObject({
      code: 'volume_attached',
      message:
        'The application files uses this volume. Remove it from its configuration and deploy, or delete the application, before deleting its data.',
    });
    expect(
      refusal({ detachedAt: null, application: null, database: { id: 'd1', name: 'orders' } }),
    ).toMatchObject({
      code: 'volume_attached',
      message: 'The database orders uses this volume: its data goes with the database.',
    });
    expect(refusal({}, { ready: true, copying: true, restoring: false })?.code).toBe(
      'volume_being_copied',
    );
    // Nor a volume that a restore fills or may go back to, even once its server was removed.
    for (const serverRemoved of [false, true])
      expect(
        refusal({ serverRemoved }, { ready: true, copying: false, restoring: true })?.code,
      ).toBe('volume_restoring');
    expect(refusal({ removal: asked() })?.code).toBe('volume_removal_requested');
    expect(refusal({}, { ready: false, copying: false, restoring: false })).toMatchObject({
      code: 'server_not_connected',
      message:
        'The server edge-1 is not connected, and only it can delete this data. Try again once it is back.',
    });
    // One that failed is asked again.
    expect(refusal({ removal: asked({ state: 'failed' }) })).toBeUndefined();
    // A server that was removed never answers: there only the record goes, whatever it was doing.
    expect(
      refusal(
        { serverRemoved: true, removal: asked() },
        { ready: false, copying: false, restoring: false },
      ),
    ).toBeUndefined();
    expect(
      refusal(
        { serverRemoved: true, detachedAt: null },
        { ready: false, copying: false, restoring: false },
      )?.code,
    ).toBe('volume_attached');
  });
});
