import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import type { DomainEvent } from '@shipkeep/domain';
import { StateReportSchema } from '@shipkeep/proto-ts';

import type { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { StateReports } from '../../fleet/application/state-reports';

import type { DeploymentTransaction } from './ports';
import {
  type MeasuredVolume,
  reportedVolumes,
  VolumeUsage,
  type VolumeUsageStore,
} from './volume-usage';

const ORG = '0190f5a8-7b1c-7e2d-8f3a-0000000000aa';
const NODE = '0190f5a8-7b1c-7e2d-8f3a-0000000000bb';
const identity = { organizationId: ORG, nodeId: NODE, serial: '01' };
const NOW = new Date('2026-12-19T12:00:00Z');
const GIB = 2 ** 30;
const minutes = (n: number) => n * 60_000;

interface Volume {
  name: string;
  sizeBytes: bigint;
}
/** A report whose server's clock is an hour ahead, with a measurement `age` old. */
function report(volumes: Volume[], age = minutes(4)) {
  const observed = NOW.getTime() + minutes(60);
  return create(StateReportSchema, {
    volumes,
    observedAt: timestampFromDate(new Date(observed)),
    volumesMeasuredAt: timestampFromDate(new Date(observed - age)),
  });
}
const volume = (changes: Partial<MeasuredVolume> = {}): MeasuredVolume => ({
  id: 'v1',
  projectId: 'project',
  environmentId: 'env',
  applicationId: 'app',
  databaseId: null,
  name: 'uploads',
  dockerName: 'sk-vol-a-uploads',
  sizeBytes: 5 * GIB,
  usedBytes: null,
  measuredAt: null,
  ...changes,
});

function setup(stored: MeasuredVolume[]) {
  const recorded: { id: string; usedBytes: number; measuredAt: Date }[] = [];
  const asked: string[][] = [];
  const events: DomainEvent[] = [];
  const store: VolumeUsageStore = {
    onNode: (organizationId, nodeId, names) => {
      asked.push([organizationId, nodeId, ...names]);
      return Promise.resolve(stored.filter((each) => names.includes(each.dockerName)));
    },
    record: (_organization, measures, measuredAt) => {
      recorded.push(...measures.map((measure) => ({ ...measure, measuredAt })));
      return Promise.resolve();
    },
  };
  const transaction: DeploymentTransaction = { runTenant: (_org, work) => work() };
  const bus = {
    publish: (batch: DomainEvent[]) => {
      events.push(...batch);
      return Promise.resolve();
    },
  } as unknown as DomainEventBus;
  return {
    usage: new VolumeUsage(store, transaction, new StateReports(), bus),
    recorded,
    asked,
    events,
  };
}

describe('VolumeUsage', () => {
  it('keeps the last size with its time, whatever the server’s clock says', async () => {
    const { usage, recorded, asked, events } = setup([volume()]);
    await usage.record(
      identity,
      report([
        { name: 'sk-vol-a-uploads', sizeBytes: 100n },
        // Another server's, another organization's or none: not among this node's volumes.
        { name: 'sk-vol-b-uploads', sizeBytes: 200n },
      ]),
      NOW,
    );
    expect(asked).toEqual([[ORG, NODE, 'sk-vol-a-uploads', 'sk-vol-b-uploads']]);
    expect(recorded).toEqual([
      { id: 'v1', usedBytes: 100, measuredAt: new Date('2026-12-19T11:56:00Z') },
    ]);
    expect(events).toEqual([]);
  });

  it('writes one measurement once, though every report repeats it', async () => {
    const kept = volume({ usedBytes: 100, measuredAt: new Date(NOW.getTime() - minutes(4)) });
    const { usage, recorded } = setup([kept]);
    const same = [{ name: kept.dockerName, sizeBytes: 100n }];
    // The same one, a little later or sooner on the way; then an older one.
    for (const age of [minutes(4) - 900, minutes(4) + 900, minutes(20)])
      await usage.record(identity, report(same, age), NOW);
    expect(recorded).toEqual([]);
    // The next one, of the same size.
    await usage.record(identity, report(same, minutes(0)), NOW);
    expect(recorded).toEqual([{ id: 'v1', usedBytes: 100, measuredAt: NOW }]);
  });

  it('audits a volume that crosses 80 % of its size, or its size, in both directions', async () => {
    for (const [before, after, change] of [
      [null, 3 * GIB, undefined],
      [null, 4 * GIB, ['ok', 'high']],
      [3 * GIB, 6 * GIB, ['ok', 'over']],
      [4 * GIB, 5 * GIB, undefined],
      [6 * GIB, GIB, ['over', 'ok']],
    ] as const) {
      const measuredAt = before === null ? null : new Date(NOW.getTime() - minutes(30));
      const { usage, events } = setup([volume({ usedBytes: before, measuredAt })]);
      await usage.record(
        identity,
        report([{ name: 'sk-vol-a-uploads', sizeBytes: BigInt(after) }]),
        NOW,
      );
      expect(
        events.map(({ type, actor, target, payload }) => [type, actor, target.id, payload]),
        `${String(before)} to ${String(after)}`,
      ).toEqual(
        change
          ? [
              [
                'volume.usage_level_changed',
                { kind: 'node', id: NODE },
                'v1',
                expect.objectContaining({
                  from: change[0],
                  to: change[1],
                  usedBytes: after,
                  sizeBytes: 5 * GIB,
                  nodeId: NODE,
                }),
              ],
            ]
          : [],
      );
    }
  });

  it('names the database whose volume fills up', async () => {
    const { usage, events } = setup([volume({ applicationId: null, databaseId: 'db' })]);
    await usage.record(
      identity,
      report([{ name: 'sk-vol-a-uploads', sizeBytes: 6n * 2n ** 30n }]),
      NOW,
    );
    expect(events.map(({ payload }) => payload)).toEqual([
      expect.objectContaining({ applicationId: null, databaseId: 'db', to: 'over' }),
    ]);
  });

  it('ignores a list with anything invalid in it, whole', async () => {
    const good = { name: 'sk-vol-a-uploads', sizeBytes: 1n };
    for (const volumes of [
      [good, { name: 'sk-vol-a-cache', sizeBytes: 2n ** 64n - 1n }],
      [good, { name: 'sk-vol-a-cache', sizeBytes: 2n ** 50n + 1n }],
      [good, { name: '../../etc', sizeBytes: 1n }],
      [good, { name: "sk-a'; DROP TABLE volumes; --", sizeBytes: 1n }],
      [good, { name: `sk-${'a'.repeat(61)}`, sizeBytes: 1n }],
      [good, good],
      Array.from({ length: 257 }, (_, i) => ({ name: `sk-v-${String(i)}`, sizeBytes: 1n })),
    ]) {
      const { usage, recorded, asked } = setup([volume()]);
      expect(reportedVolumes(report(volumes))).toBeUndefined();
      await usage.record(identity, report(volumes), NOW);
      expect([recorded, asked]).toEqual([[], []]);
    }
  });

  it('never dates a measurement in the future, nor before the last month', async () => {
    const { usage, recorded } = setup([volume()]);
    const volumes = [{ name: 'sk-vol-a-uploads', sizeBytes: 1n }];
    await usage.record(identity, report(volumes, -minutes(600)), NOW);
    await usage.record(identity, report(volumes, minutes(60 * 24 * 365)), NOW);
    expect(recorded.map(({ measuredAt }) => measuredAt.toISOString())).toEqual([
      '2026-12-19T12:00:00.000Z',
      '2026-11-19T12:00:00.000Z',
    ]);
  });

  it('reads nothing for an agent that measured nothing', async () => {
    const { usage, asked } = setup([volume()]);
    const observedAt = timestampFromDate(NOW);
    await usage.record(identity, create(StateReportSchema, { observedAt }), NOW);
    // Names without the time of their measurement say nothing.
    await usage.record(
      identity,
      create(StateReportSchema, { observedAt, volumes: [{ name: 'sk-a', sizeBytes: 1n }] }),
      NOW,
    );
    expect(asked).toEqual([]);
  });
});
