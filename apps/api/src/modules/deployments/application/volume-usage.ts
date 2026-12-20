import { timestampMs } from '@bufbuild/protobuf/wkt';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { createEvent, usageLevel } from '@shipkeep/domain';
import type { StateReport } from '@shipkeep/proto-ts';

import { DomainEventBus } from '../../../platform/events/domain-event-bus';
import { StateReports } from '../../fleet/application/state-reports';
import type { NodeIdentity } from '../../fleet/domain/node-identity';

import { DEPLOYMENT_TRANSACTION, type DeploymentTransaction } from './ports';

/** A volume as stored, whoever it belongs to: its place, its declared size and its last measure. */
export interface MeasuredVolume {
  readonly id: string;
  readonly projectId: string;
  readonly environmentId: string;
  readonly applicationId: string | null;
  readonly databaseId: string | null;
  readonly name: string;
  readonly dockerName: string;
  readonly sizeBytes: number;
  /** Both null before the first measurement. */
  readonly usedBytes: number | null;
  readonly measuredAt: Date | null;
}

export const VOLUME_USAGE_STORE = Symbol('VolumeUsageStore');
/** Every method runs inside `runTenant` for the organization. */
export interface VolumeUsageStore {
  /** Those of the server's volumes that have one of these names in Docker. */
  onNode(
    organizationId: string,
    nodeId: string,
    dockerNames: readonly string[],
  ): Promise<MeasuredVolume[]>;
  record(
    organizationId: string,
    measures: readonly { readonly id: string; readonly usedBytes: number }[],
    measuredAt: Date,
  ): Promise<void>;
}

/** The agent reports at most this many (volumesize.MaxVolumes). */
const MAX_VOLUMES = 256;
const DOCKER_NAME = /^sk-[a-z0-9-]{1,60}$/;
/** 1 PiB: no volume holds more. */
const MAX_BYTES = 2n ** 50n;
/** The same measurement comes in every report: its age varies by what the report took to arrive. */
const SAME_MEASURE_MS = 60_000;
const DAY_MS = 86_400_000;

/** What each volume holds, by its name in Docker, or undefined when anything in it is not valid. */
export function reportedVolumes(report: StateReport): Map<string, number> | undefined {
  if (report.volumes.length > MAX_VOLUMES) return undefined;
  const volumes = new Map<string, number>();
  for (const { name, sizeBytes } of report.volumes) {
    if (!DOCKER_NAME.test(name) || volumes.has(name) || sizeBytes < 0n || sizeBytes > MAX_BYTES)
      return undefined;
    volumes.set(name, Number(sizeBytes));
  }
  return volumes;
}

/**
 * Keeps what agents measure of their volumes (ADR 0038, section 9): the last value, with its time.
 * The identity comes from the node's certificate and only that node's volumes are read, so a report
 * cannot touch another server or organization; a name that is none of them is left out. A volume
 * that crosses 80 % of its size, or the size itself, is audited, in both directions.
 */
@Injectable()
export class VolumeUsage implements OnModuleInit {
  private readonly logger = new Logger(VolumeUsage.name);

  constructor(
    @Inject(VOLUME_USAGE_STORE) private readonly store: VolumeUsageStore,
    @Inject(DEPLOYMENT_TRANSACTION) private readonly transaction: DeploymentTransaction,
    private readonly reports: StateReports,
    private readonly events: DomainEventBus,
  ) {}

  onModuleInit(): void {
    this.reports.register((identity, report) => this.record(identity, report));
  }

  async record(identity: NodeIdentity, report: StateReport, now = new Date()): Promise<void> {
    // An agent that predates the measurement, or has not made one yet, says nothing.
    if (!report.volumesMeasuredAt || !report.observedAt || !report.volumes.length) return;
    const reported = reportedVolumes(report);
    if (!reported) {
      // The agent checks and bounds its list, so this is a bug or a tampered agent.
      this.logger.warn({ nodeId: identity.nodeId }, 'invalid volume sizes ignored');
      return;
    }
    // Both times are the server's: their difference holds whatever its clock says.
    const age = timestampMs(report.observedAt) - timestampMs(report.volumesMeasuredAt);
    const measuredAt = new Date(now.getTime() - Math.min(Math.max(age, 0), 30 * DAY_MS));
    const { organizationId, nodeId } = identity;
    await this.transaction.runTenant(organizationId, async () => {
      const stored = await this.store.onNode(organizationId, nodeId, [...reported.keys()]);
      const measured = stored.flatMap((volume) => {
        const usedBytes = reported.get(volume.dockerName);
        return usedBytes === undefined || sameMeasure(volume, usedBytes, measuredAt)
          ? []
          : [{ volume, usedBytes }];
      });
      if (!measured.length) return;
      await this.store.record(
        organizationId,
        measured.map(({ volume, usedBytes }) => ({ id: volume.id, usedBytes })),
        measuredAt,
      );
      const events = measured.flatMap(({ volume, usedBytes }) => {
        const from = usageLevel(volume.usedBytes, volume.sizeBytes);
        const to = usageLevel(usedBytes, volume.sizeBytes);
        if (from === to) return [];
        return createEvent({
          type: 'volume.usage_level_changed',
          organizationId,
          actor: { kind: 'node', id: nodeId },
          target: { type: 'volume', id: volume.id },
          payload: {
            projectId: volume.projectId,
            environmentId: volume.environmentId,
            applicationId: volume.applicationId,
            databaseId: volume.databaseId,
            nodeId,
            name: volume.name,
            from,
            to,
            usedBytes,
            sizeBytes: volume.sizeBytes,
          },
          occurredAt: now,
        });
      });
      if (events.length) await this.events.publish(events);
    });
  }
}

/** A measurement already kept, or older than the one kept. */
function sameMeasure(volume: MeasuredVolume, usedBytes: number, measuredAt: Date): boolean {
  if (!volume.measuredAt) return false;
  const newer = measuredAt.getTime() - volume.measuredAt.getTime();
  return newer < -SAME_MEASURE_MS || (newer < SAME_MEASURE_MS && volume.usedBytes === usedBytes);
}
