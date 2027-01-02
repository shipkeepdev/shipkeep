import { ApiProperty, PickType } from '@nestjs/swagger';
import { DEPLOYMENT_STATES, MAINTENANCE_CHANGES } from '@shipkeep/domain';

import { APPLICATION_SOURCES } from '../../apps/domain/application';
import { DatabaseDto, databaseDto } from '../../data/interface/database.dto';
import { NODE_STATUSES } from '../../fleet/domain/node';
import type { EnvironmentMap } from '../application/environment-maps';
import { MAPPED } from '../application/map-facts';
import { APPLICATION_STATES } from '../domain/application-state';

export class MapServerDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({
    enum: NODE_STATUSES,
    description: '`down`: it does not answer, and what it last said of its containers is not now.',
  })
  status!: string;
}
export class MapDomainDto {
  @ApiProperty() hostname!: string;
  @ApiProperty({ description: 'Given by `auto_domain`, and not listed in the configuration.' })
  automatic!: boolean;
  @ApiProperty({ description: 'False for a test address, in plain HTTP.' }) https!: boolean;
}
export class MapPlacementDto {
  @ApiProperty({ format: 'uuid', description: 'One of `servers`.' }) id!: string;
  @ApiProperty({ type: 'integer' }) replicas!: number;
  @ApiProperty({ type: 'integer', description: 'How many of them are known to run.' })
  running!: number;
}
export class MapVolumeDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ format: 'uuid', description: 'The one of `servers` that holds its data.' })
  serverId!: string;
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'When the last successful backup that is kept ended; null when none is.',
  })
  lastBackupAt!: string | null;
}
export class MapDeploymentDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: DEPLOYMENT_STATES }) state!: string;
  @ApiProperty() stop!: boolean;
  @ApiProperty({ enum: MAINTENANCE_CHANGES, nullable: true }) maintenance!:
    'enter' | 'leave' | null;
  @ApiProperty() recreate!: boolean;
  @ApiProperty({ format: 'date-time' }) startedAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) finishedAt!: string | null;
}
export class MapRepositoryDto {
  @ApiProperty({ description: '`owner/name`, as GitHub names the repository.' }) fullName!: string;
  @ApiProperty() branch!: string;
}
export class MapApplicationDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ enum: APPLICATION_SOURCES }) source!: string;
  @ApiProperty({
    type: MapRepositoryDto,
    nullable: true,
    description: 'What it is built from, with source git.',
  })
  repository!: MapRepositoryDto | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The image its configuration names; null when it is built from a repository.',
  })
  image!: string | null;
  @ApiProperty({
    enum: APPLICATION_STATES,
    description:
      'What it does now, from its replicas. `running`: some run, and none of those asked for is missing, though a server may not have looked at all of them yet; `degraded`: some run, others are missing; `down`: none runs; `unknown`: none is known to run, and a server has not looked at all of them yet; `stopped` and `maintenance`: someone asked for it; `not_deployed`: no deployment succeeded yet.',
  })
  state!: string;
  @ApiProperty({
    type: 'integer',
    nullable: true,
    description: 'The number of the release that serves, null when none does.',
  })
  release!: number | null;
  @ApiProperty({ type: 'integer', description: 'The replicas its configuration asks for.' })
  asked!: number;
  @ApiProperty({ type: [MapDomainDto] }) domains!: MapDomainDto[];
  @ApiProperty({ type: [MapPlacementDto], description: 'Where its replicas are.' })
  servers!: MapPlacementDto[];
  @ApiProperty({ type: [MapVolumeDto], description: 'Those it mounts, by name.' })
  volumes!: MapVolumeDto[];
  @ApiProperty({
    type: MapDeploymentDto,
    nullable: true,
    description: 'Its last deployment, ended or not.',
  })
  deployment!: MapDeploymentDto | null;
}
/** What a list shows of a database, each field as its own route gives it. */
export class MapDatabaseDto extends PickType(DatabaseDto, [
  'id',
  'name',
  'engine',
  'major',
  'state',
  'server',
  'container',
  'diskBytes',
  'volume',
  'backup',
  'restore',
  'updatedAt',
]) {}
export class MapLinkDto {
  @ApiProperty({ format: 'uuid', description: 'The application that names the other.' })
  from!: string;
  @ApiProperty({ format: 'uuid', description: 'The application or the database it names.' })
  to!: string;
  @ApiProperty({
    type: [String],
    description: 'The variables that name it. Their values are never given.',
  })
  variables!: string[];
}
export class EnvironmentMapDto {
  @ApiProperty({
    type: [MapApplicationDto],
    description: `By name, at most ${String(MAPPED)}.`,
  })
  applications!: MapApplicationDto[];
  @ApiProperty({ type: [MapDatabaseDto], description: `By name, at most ${String(MAPPED)}.` })
  databases!: MapDatabaseDto[];
  @ApiProperty({
    type: [MapServerDto],
    description: 'Those that hold one of them, or a volume that one mounts.',
  })
  servers!: MapServerDto[];
  @ApiProperty({
    type: [MapLinkDto],
    description:
      'A database in `databases`, or a variable whose value names another service of the environment, by a domain or by its name on the private network. Says that one names the other, not that requests go that way.',
  })
  links!: MapLinkDto[];
  @ApiProperty({
    description: 'True when there are more applications, databases or volumes than listed.',
  })
  truncated!: boolean;
}

export function environmentMapDto(map: EnvironmentMap): EnvironmentMapDto {
  return {
    applications: map.applications.map(
      ({ domains, servers, volumes, deployment, repository, ...application }) => ({
        ...application,
        repository: repository && { ...repository },
        domains: domains.map((domain) => ({ ...domain })),
        servers: servers.map((server) => ({ ...server })),
        volumes: volumes.map(({ lastBackupAt, ...volume }) => ({
          ...volume,
          lastBackupAt: lastBackupAt?.toISOString() ?? null,
        })),
        deployment: deployment && {
          ...deployment,
          startedAt: deployment.startedAt.toISOString(),
          finishedAt: deployment.finishedAt?.toISOString() ?? null,
        },
      }),
    ),
    databases: map.databases.map((view) => {
      const { id, name, engine, major, state, server, container, ...rest } = databaseDto(view);
      const { diskBytes, volume, backup, restore, updatedAt } = rest;
      const placed = { server, container, diskBytes, volume };
      return { id, name, engine, major, state, ...placed, backup, restore, updatedAt };
    }),
    servers: map.servers.map((server) => ({ ...server })),
    links: map.links.map(({ from, to, variables }) => ({ from, to, variables: [...variables] })),
    truncated: map.truncated,
  };
}
