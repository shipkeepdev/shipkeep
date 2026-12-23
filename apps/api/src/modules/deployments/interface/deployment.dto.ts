import { ApiProperty } from '@nestjs/swagger';
import {
  DEPLOYMENT_STATES,
  MAINTENANCE_CHANGES,
  USAGE_LEVELS,
  type UsageLevel,
  usageLevel,
} from '@shipkeep/domain';
import { IsString, Length, Matches } from 'class-validator';

import { ApplicationPathDto } from '../../apps/interface/application.dto';
import { ACTION_REASONS, type ActionReason } from '../../fleet/domain/agent-action';

import { AgentActionDto } from './agent-action.dto';
import { OBSERVED_STATES, type ReplicaStatus, STOP_REASONS } from '../domain/observations';
import type { DeploymentStep } from '../domain/timeline';
import { DEPLOYMENT_TRIGGERS, type DeploymentRecord, type Release } from '../domain/release';
import { volumeRemoval } from '../domain/volume-removal';
import type { StoredVolume } from '../domain/volumes';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export class DeploymentPathDto extends ApplicationPathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) deploymentId!: string;
}

export class DeleteApplicationDto {
  @ApiProperty({
    maxLength: 2048,
    description: 'Confirmation token for `application.delete` on this application (SPEC 3.6).',
  })
  @IsString()
  @Length(1, 2048)
  confirmation!: string;
}

export class DeploymentDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) releaseId!: string;
  @ApiProperty({ enum: DEPLOYMENT_STATES }) state!: string;
  @ApiProperty({ description: 'False for image sources: nothing is built.' }) build!: boolean;
  @ApiProperty({ description: 'True when a release command runs before the switch.' })
  release!: boolean;
  @ApiProperty({
    description:
      'True for a stop: nothing is started, and the routes and running replicas are removed.',
  })
  stop!: boolean;
  @ApiProperty({
    enum: MAINTENANCE_CHANGES,
    nullable: true,
    description:
      'Set for a maintenance change (ADR 0025): `enter` puts the maintenance page on the routes, `leave` the replicas again. Nothing is started or stopped. Null otherwise.',
  })
  maintenance!: 'enter' | 'leave' | null;
  @ApiProperty({
    description:
      'True when the previous release stops before the new one starts (`deploy.strategy: recreate`, ADR 0038): the deployment then goes through `stopping`.',
  })
  recreate!: boolean;
  @ApiProperty({ enum: DEPLOYMENT_TRIGGERS }) trigger!: string;
  @ApiProperty({ type: String, nullable: true }) actorId!: string | null;
  @ApiProperty({ type: String, nullable: true, maxLength: 512 }) error!: string | null;
  @ApiProperty({ format: 'date-time' }) startedAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) finishedAt!: string | null;
}
export class DeploymentListDto {
  @ApiProperty({ type: [DeploymentDto], description: 'Most recent first, at most 50.' })
  items!: DeploymentDto[];
}

export class ReleaseDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: 'integer' }) number!: number;
  @ApiProperty() image!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Set once the image is resolved.' })
  imageDigest!: string | null;
  @ApiProperty({ type: 'object', additionalProperties: true }) config!: object;
  @ApiProperty() configSha!: string;
  @ApiProperty({
    type: String,
    nullable: true,
    description:
      "The commit a Git application's configuration was read from; null for an image application.",
  })
  commitSha!: string | null;
  @ApiProperty({ type: String, nullable: true }) createdBy!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}
export class ReleaseListDto {
  @ApiProperty({ type: [ReleaseDto], description: 'Most recent first, at most 50.' })
  items!: ReleaseDto[];
}

export class ReplicaDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) releaseId!: string;
  @ApiProperty({ type: 'integer' }) replica!: number;
  @ApiProperty({ format: 'uuid' }) nodeId!: string;
  @ApiProperty() nodeName!: string;
  @ApiProperty() container!: string;
  @ApiProperty({
    type: String,
    nullable: true,
    enum: OBSERVED_STATES,
    description: 'What the agent last saw; null until it has seen the container.',
  })
  state!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    enum: STOP_REASONS,
    description:
      'Why its agent stopped it itself: disk_limit when it wrote more than its disk budget (ADR 0022).',
  })
  stopReason!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) observedAt!: string | null;
}
export class ReplicaListDto {
  @ApiProperty({ type: [ReplicaDto] }) items!: ReplicaDto[];
}

export function replicaDto(replica: ReplicaStatus): ReplicaDto {
  return {
    id: replica.id,
    releaseId: replica.releaseId,
    replica: replica.replica,
    nodeId: replica.nodeId,
    nodeName: replica.nodeName,
    container: replica.container,
    state: replica.state,
    stopReason: replica.stopReason,
    observedAt: replica.observedAt?.toISOString() ?? null,
  };
}

export class VolumeRemovalDto {
  @ApiProperty({
    enum: ['requested', 'failed'],
    description: '`requested` until the server answers; `failed` can be asked again.',
  })
  state!: 'requested' | 'failed';
  @ApiProperty({ type: String, format: 'date-time' }) askedAt!: string;
  @ApiProperty({ enum: ACTION_REASONS, nullable: true, description: 'Why it failed.' })
  reason!: ActionReason | null;
}
export class VolumeDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ description: 'Its name under `volumes` in the configuration.' }) name!: string;
  @ApiProperty({ format: 'uuid' }) nodeId!: string;
  @ApiProperty({ description: 'The server that stores it, and runs the application.' })
  nodeName!: string;
  @ApiProperty({
    type: 'integer',
    description: 'The size it is declared with, which its server keeps room for. Not a limit.',
  })
  sizeBytes!: number;
  @ApiProperty({
    type: 'integer',
    nullable: true,
    description: 'What it held at `measuredAt`; null before its server measured it.',
  })
  usedBytes!: number | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) measuredAt!: string | null;
  @ApiProperty({
    type: String,
    enum: USAGE_LEVELS,
    nullable: true,
    description:
      '`high` from 80 % of its size, `over` past it; null before its server measured it.',
  })
  usage!: UsageLevel | null;
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'Since when no release mounts it; null while the application uses it.',
  })
  detachedAt!: string | null;
  @ApiProperty({
    description:
      'Its server was removed: the data stays on its disk, out of reach. Removing the volume then ' +
      'only forgets it.',
  })
  serverRemoved!: boolean;
  @ApiProperty({
    type: VolumeRemovalDto,
    nullable: true,
    description: 'The removal of its data, once asked; the volume goes when it succeeds.',
  })
  removal!: VolumeRemovalDto | null;
}
export class VolumeListDto {
  @ApiProperty({ type: [VolumeDto], description: 'By name, detached ones included.' })
  items!: VolumeDto[];
}

export function volumeDto(volume: StoredVolume, now = new Date()): VolumeDto {
  const removal = volumeRemoval(volume.removal, now);
  return {
    id: volume.id,
    name: volume.name,
    nodeId: volume.nodeId,
    nodeName: volume.serverName,
    sizeBytes: volume.sizeBytes,
    usedBytes: volume.usedBytes,
    measuredAt: volume.measuredAt?.toISOString() ?? null,
    usage: volume.usedBytes === null ? null : usageLevel(volume.usedBytes, volume.sizeBytes),
    detachedAt: volume.detachedAt?.toISOString() ?? null,
    serverRemoved: volume.serverRemoved,
    removal: removal && { ...removal, askedAt: removal.askedAt.toISOString() },
  };
}

export class QueuedDeploymentDto {
  @ApiProperty({ type: ReleaseDto }) release!: ReleaseDto;
  @ApiProperty({ type: DeploymentDto }) deployment!: DeploymentDto;
}

export function deploymentDto(deployment: DeploymentRecord): DeploymentDto {
  return {
    id: deployment.id,
    releaseId: deployment.releaseId,
    state: deployment.state,
    build: deployment.plan.build,
    release: deployment.plan.release,
    stop: deployment.plan.stop === true,
    maintenance: deployment.plan.maintenance ?? null,
    recreate: deployment.plan.recreate === true,
    trigger: deployment.trigger,
    actorId: deployment.actorId,
    error: deployment.error,
    startedAt: deployment.startedAt.toISOString(),
    finishedAt: deployment.finishedAt?.toISOString() ?? null,
  };
}

export function releaseDto(release: Release): ReleaseDto {
  return {
    id: release.id,
    number: release.number,
    image: release.image,
    imageDigest: release.imageDigest,
    config: release.config,
    configSha: release.configSha,
    commitSha: release.commitSha,
    createdBy: release.createdBy,
    createdAt: release.createdAt.toISOString(),
  };
}

export class DeploymentStepDto {
  @ApiProperty({ type: String, nullable: true, enum: DEPLOYMENT_STATES }) from!: string | null;
  @ApiProperty({ enum: DEPLOYMENT_STATES }) to!: string;
  @ApiProperty({ format: 'date-time', description: 'When the deployment entered `to`.' })
  at!: string;
  @ApiProperty({ type: String, nullable: true, maxLength: 512, description: 'For `failed`.' })
  reason!: string | null;
}
export class DeploymentTimelineDto {
  @ApiProperty({ type: [DeploymentStepDto], description: 'Audited state changes, oldest first.' })
  steps!: DeploymentStepDto[];
  @ApiProperty({
    type: [AgentActionDto],
    description: 'Agent actions the deployment requested, oldest first, at most 200.',
  })
  actions!: AgentActionDto[];
  @ApiProperty({ description: 'True when the deployment requested more actions than listed.' })
  truncated!: boolean;
}

export function deploymentStepDto(step: DeploymentStep): DeploymentStepDto {
  return { from: step.from, to: step.to, at: step.at.toISOString(), reason: step.reason };
}
