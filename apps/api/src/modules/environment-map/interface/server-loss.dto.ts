import { ApiProperty } from '@nestjs/swagger';
import { Length, Matches } from 'class-validator';

import { EnvironmentPathDto } from '../../organizations/interface/resource.dto';
import { RECOVERIES, type ServerLoss } from '../application/server-losses';
import { APPLICATION_STATES } from '../domain/application-state';

import { MapServerDto } from './environment-map.dto';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export class MapServerPathDto extends EnvironmentPathDto {
  @ApiProperty({ format: 'uuid', description: 'One of the `servers` of the map.' })
  @Length(36, 36)
  @Matches(UUID)
  nodeId!: string;
}
const LAST_BACKUP = {
  type: String,
  format: 'date-time',
  nullable: true,
  description:
    'When the last successful backup that is kept ended: what came after is lost. Null when none is kept: everything is lost.',
} as const;
export class LostDatabaseDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty(LAST_BACKUP) lastBackupAt!: string | null;
}
export class LostVolumeDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Null once its application is deleted.',
  })
  applicationId!: string | null;
  @ApiProperty(LAST_BACKUP) lastBackupAt!: string | null;
}
export class NextServerDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ type: 'integer' }) replicas!: number;
}
export class ApplicationWithoutServerDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({
    enum: APPLICATION_STATES,
    description:
      'What it would do, from the replicas it has on other servers. One that refers to a lost database may still be `running`, without it.',
  })
  state!: string;
  @ApiProperty({ type: 'integer', description: 'The replicas that would still run.' })
  running!: number;
  @ApiProperty({
    type: [String],
    format: 'uuid',
    description: 'The lost databases its configuration refers to.',
  })
  databases!: string[];
  @ApiProperty({ type: [String], format: 'uuid', description: 'The lost volumes it mounts.' })
  volumes!: string[];
  @ApiProperty({
    enum: RECOVERIES,
    description:
      '`redeploy`: a deployment would put all its replicas on `servers`; `restore`: its data has to come back from a backup first; `refused`: no other server takes it, for the reason in `refusal`. Shipkeep does none of it by itself.',
  })
  recovery!: string;
  @ApiProperty({ type: [NextServerDto] }) servers!: NextServerDto[];
  @ApiProperty({ type: String, nullable: true }) refusal!: string | null;
}
export class ServerLossDto {
  @ApiProperty({ type: MapServerDto }) server!: MapServerDto;
  @ApiProperty({
    type: [ApplicationWithoutServerDto],
    description:
      'Those that run and have a replica, a volume or a database there, by name. The others would notice nothing by themselves.',
  })
  applications!: ApplicationWithoutServerDto[];
  @ApiProperty({ type: [LostDatabaseDto] }) databases!: LostDatabaseDto[];
  @ApiProperty({
    type: [LostVolumeDto],
    description: 'Those of applications, the ones that nothing mounts any more included.',
  })
  volumes!: LostVolumeDto[];
  @ApiProperty({
    description: 'True when the environment has more than its map shows: the rest is not counted.',
  })
  truncated!: boolean;
}

export function serverLossDto(loss: ServerLoss): ServerLossDto {
  const at = (date: Date | null) => date?.toISOString() ?? null;
  return {
    server: { ...loss.server },
    applications: loss.applications.map(({ databases, volumes, servers, ...application }) => ({
      ...application,
      databases: [...databases],
      volumes: [...volumes],
      servers: servers.map((server) => ({ ...server })),
    })),
    databases: loss.databases.map(({ id, lastBackupAt }) => ({
      id,
      lastBackupAt: at(lastBackupAt),
    })),
    volumes: loss.volumes.map(({ lastBackupAt, ...volume }) => ({
      ...volume,
      lastBackupAt: at(lastBackupAt),
    })),
    truncated: loss.truncated,
  };
}
