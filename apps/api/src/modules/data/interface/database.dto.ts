import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { USAGE_LEVELS, type UsageLevel, usageLevel } from '@shipkeep/domain';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

import { NamedRefDto } from '../../deployments/interface/node-replica.dto';
import { ApplicationEnvironmentPathDto } from '../../apps/interface/application.dto';
import {
  DatabaseBackupsDto,
  databaseBackupsDto,
} from '../../backups/interface/database-backups.dto';
import { RESTORE_STATES } from '../../backups/domain/restore';
import { APART_REASONS } from '../../deployments/domain/databases';
import { OBSERVED_STATES } from '../../deployments/domain/observations';
import type { DatabaseView } from '../application/database-commands';
import type { PlacedDatabase } from '../application/organization-databases';
import {
  DATABASE_LIMITS,
  DATABASE_NAME,
  DATABASE_STATES,
  imageVersion,
  newerImage,
  VOLUME_NAME,
} from '../domain/database';
import { ROTATION_PROBLEMS, ROTATION_REASONS } from '../domain/database-rotation';
import { ENGINES } from '../domain/engine-catalogue';
import { dataMemoryBytes, engineRuntime, leastDiskPercent } from '../domain/engine-runtime';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const { cpuMillis, memoryBytes, diskBytes } = DATABASE_LIMITS;
const amount = (limit: { min: number; max: number; default: number }) => ({
  type: 'integer' as const,
  minimum: limit.min,
  maximum: limit.max,
  default: limit.default,
});

export class EngineVersionDto {
  @ApiProperty({ description: 'What a new database asks for. It never changes.' }) major!: string;
  @ApiProperty({ description: 'The version of its official image.' }) version!: string;
}
export class EngineDto {
  @ApiProperty({ enum: ENGINES.map(({ id }) => id) }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ description: 'The license its users accept: Shipkeep redistributes no engine.' })
  license!: string;
  @ApiProperty({ type: 'integer' }) port!: number;
  @ApiProperty({ type: 'integer', description: 'The least memory a database of it takes.' })
  minMemoryBytes!: number;
  @ApiProperty({ type: 'integer', description: 'The least disk a database of it takes.' })
  minDiskBytes!: number;
  @ApiProperty({
    type: 'integer',
    nullable: true,
    description:
      'The part of its memory that its data may fill, in percent, for an engine that keeps all of it there: once it is full, writes are refused. Null for one whose disk is the limit.',
  })
  dataMemoryPercent!: number | null;
  @ApiProperty({
    type: 'integer',
    nullable: true,
    description:
      'The least disk such an engine takes, in percent of its memory. Null for the others.',
  })
  leastDiskPercent!: number | null;
  @ApiProperty({ type: [EngineVersionDto], description: 'Newest first: the first is the default.' })
  versions!: EngineVersionDto[];
}
export class EngineListDto {
  @ApiProperty({ type: [EngineDto] }) items!: EngineDto[];
}

/** The catalogue, for whoever creates a database. */
export function engineListDto(): EngineListDto {
  return {
    items: ENGINES.map(
      ({ id, name, license, minMemoryBytes, minDiskBytes, dataMemoryPercent, versions }) => ({
        id,
        name,
        license,
        port: engineRuntime(id).port,
        minMemoryBytes,
        minDiskBytes: minDiskBytes ?? DATABASE_LIMITS.diskBytes.min,
        dataMemoryPercent,
        leastDiskPercent: leastDiskPercent(id) ?? null,
        versions: versions.map(({ major, image }) => ({
          major,
          version: imageVersion(image) ?? major,
        })),
      }),
    ),
  };
}

export class DatabaseEnvironmentPathDto extends ApplicationEnvironmentPathDto {}
export class DatabasePathDto extends DatabaseEnvironmentPathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) databaseId!: string;
}

export class CreateDatabaseDto {
  @ApiProperty({
    pattern: DATABASE_NAME.source,
    description: 'Unique in its environment, applications included: it is part of its address.',
  })
  @Matches(DATABASE_NAME)
  name!: string;
  @ApiProperty({ enum: ENGINES.map(({ id }) => id) })
  @IsIn(ENGINES.map(({ id }) => id))
  engine!: string;
  @ApiPropertyOptional({
    description: 'The major version, the newest one by default. It never changes.',
    enum: ENGINES.flatMap(({ versions }) => versions.map(({ major }) => major)),
  })
  @IsOptional()
  @IsString()
  @MaxLength(8)
  major?: string;
  @ApiPropertyOptional(amount(cpuMillis))
  @IsOptional()
  @IsInt()
  @Min(cpuMillis.min)
  @Max(cpuMillis.max)
  cpuMillis?: number;
  @ApiPropertyOptional({
    ...amount(memoryBytes),
    description: 'Each engine has its own least memory: `minMemoryBytes` of the engines offered.',
  })
  @IsOptional()
  @IsInt()
  @Min(memoryBytes.min)
  @Max(memoryBytes.max)
  memoryBytes?: number;
  @ApiPropertyOptional({
    ...amount(diskBytes),
    description: 'The size its volume is declared with. Nothing on the server enforces it.',
  })
  @IsOptional()
  @IsInt()
  @Min(diskBytes.min)
  @Max(diskBytes.max)
  diskBytes?: number;
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'The server that will hold its data. Placement chooses one when left out.',
  })
  @IsOptional()
  @Matches(UUID)
  serverId?: string;
}

const asBackedUp = ({ min, max }: { min: number; max: number }) => ({
  type: 'integer' as const,
  minimum: min,
  maximum: max,
  description: 'What the backed up database had, when left out.',
});
/** Where a backup is restored, and as what. Its engine is the backup's. */
export class RestoreBackupDto extends OmitType(CreateDatabaseDto, ['engine'] as const) {
  @ApiPropertyOptional({
    format: 'uuid',
    description: "The project of the new database: the backup's when left out.",
  })
  @IsOptional()
  @Matches(UUID)
  projectId?: string;
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      "The environment of the new database, in that project: the backup's when left out. Deploying there is needed, and in the backup's own environment.",
  })
  @IsOptional()
  @Matches(UUID)
  environmentId?: string;
  @ApiPropertyOptional({
    description: "The backup's major version when left out, or a later one. It never changes.",
    enum: ENGINES.flatMap(({ versions }) => versions.map(({ major }) => major)),
  })
  override major?: string;
  @ApiPropertyOptional(asBackedUp(cpuMillis))
  override cpuMillis?: number;
  @ApiPropertyOptional(asBackedUp(memoryBytes))
  override memoryBytes?: number;
  @ApiPropertyOptional(asBackedUp(diskBytes))
  override diskBytes?: number;
}

export class RestoreInPlaceDto {
  @ApiProperty({
    maxLength: 2048,
    description: 'Confirmation token for `database.restore` on this database (SPEC 3.6).',
  })
  @IsString()
  @Length(1, 2048)
  confirmation!: string;
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'The server that will hold the restored data: its own when left out, or the one placement chooses once its own was removed.',
  })
  @IsOptional()
  @Matches(UUID)
  serverId?: string;
  @ApiPropertyOptional({
    type: [String],
    format: 'uuid',
    description:
      'The applications that cannot follow the database to that server, all of those that 409 `applications_left_behind` names and no other. They do not reach it once it is restored.',
  })
  @IsOptional()
  @IsArray()
  @Matches(UUID, { each: true })
  leavingBehind?: string[];
}

const asItIs = ({ min, max }: { min: number; max: number }) => ({
  type: 'integer' as const,
  minimum: min,
  maximum: max,
});
/** At least one of the three; what is left out stays as it is. */
export class ResizeDatabaseDto {
  @ApiPropertyOptional(asItIs(cpuMillis))
  @IsOptional()
  @IsInt()
  @Min(cpuMillis.min)
  @Max(cpuMillis.max)
  cpuMillis?: number;
  @ApiPropertyOptional({
    ...asItIs(memoryBytes),
    description:
      'Each engine has its own least memory: `minMemoryBytes` of the engines offered. Its settings follow.',
  })
  @IsOptional()
  @IsInt()
  @Min(memoryBytes.min)
  @Max(memoryBytes.max)
  memoryBytes?: number;
  @ApiPropertyOptional({
    ...asItIs(diskBytes),
    description:
      'What its server keeps for its data, which nothing enforces: never less than the data takes.',
  })
  @IsOptional()
  @IsInt()
  @Min(diskBytes.min)
  @Max(diskBytes.max)
  diskBytes?: number;
}

export class RotatePasswordDto {
  @ApiPropertyOptional({
    description:
      'After a leak: the old password stops working at once. Applications lose their connections until they are deployed again, which starts right after. In MongoDB, a backup under way is cancelled first, and the old password works until its server has stopped it.',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  immediately?: boolean;
}

export class DeleteDatabaseDto {
  @ApiProperty({
    maxLength: 2048,
    description: 'Confirmation token for `database.delete` on this database (SPEC 3.6).',
  })
  @IsString()
  @Length(1, 2048)
  confirmation!: string;
}
export class DatabaseDeletionDto {
  @ApiProperty({
    description:
      'True: its server is asked to delete the data, and the database is `deleting` until it is gone. False: its server was removed from Shipkeep before, so only its records were deleted, and the data stays on that disk. Backups stay in both cases.',
  })
  deletesData!: boolean;
}

export class DatabaseServerDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
}
export class DatabaseContainerDto {
  @ApiProperty() name!: string;
  @ApiProperty({
    enum: OBSERVED_STATES,
    nullable: true,
    type: String,
    description: 'What its server last reported, null before it did.',
  })
  state!: string | null;
  @ApiProperty({ type: String, nullable: true }) stopReason!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) observedAt!: string | null;
}
export class DatabaseUpdateDto {
  @ApiProperty({ description: 'The minor version it brings.' }) version!: string;
  @ApiProperty({ description: 'The official image, by tag and digest.' }) image!: string;
}
export class RotationApplicationDto {
  @ApiProperty() name!: string;
  @ApiProperty({ enum: ROTATION_REASONS, description: 'Why it still has the old password.' })
  reason!: string;
}
export class RotationProblemDto {
  @ApiProperty({
    enum: ROTATION_PROBLEMS,
    description:
      '`password_not_set`: the current password works. `password_unknown`: after a leak, its server did not say whether the new one was set. `applications_left`: the old one works, since these applications use it. `applications_cut`: it does not, and they still use it. `old_password_kept`: no application uses it, and it was not removed.',
  })
  code!: string;
  @ApiProperty({ type: [RotationApplicationDto] }) applications!: RotationApplicationDto[];
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'What its server answered, in the words of `failure`.',
  })
  detail!: string | null;
}
export class ApartApplicationDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({
    enum: APART_REASONS,
    description:
      'volumes: its own are on another server. room: the server of the database cannot take it.',
  })
  reason!: string;
  @ApiProperty({ description: 'The reason in words.' }) message!: string;
}
export class DatabaseRestoreDto {
  @ApiProperty({ format: 'uuid' }) backupId!: string;
  @ApiProperty({ description: 'It takes the place of the data the database has.' })
  inPlace!: boolean;
  @ApiProperty({
    enum: RESTORE_STATES,
    description:
      'restoring: the data goes into a volume of its own, and nothing else changed. In place only: switching, that volume takes over; redeploying, the data serves and the applications out of its reach are deployed again; incomplete, it serves and some of them do not reach it.',
  })
  state!: string;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Why it failed or is incomplete, in words.',
  })
  failure!: string | null;
  @ApiProperty({
    type: [ApartApplicationDto],
    description: 'When it is incomplete: the applications that do not reach the database.',
  })
  applications!: ApartApplicationDto[];
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) endedAt!: string | null;
}
export class DatabaseVolumeDto {
  @ApiProperty() name!: string;
  @ApiProperty({ description: 'Where the engine keeps its data in the container.' }) path!: string;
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
    description: '`high` from 80 % of `diskBytes`, `over` past it.',
  })
  usage!: UsageLevel | null;
}
export class DatabaseDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ enum: ENGINES.map(({ id }) => id) }) engine!: string;
  @ApiProperty() major!: string;
  @ApiProperty({ description: 'The official image it runs, by tag and digest.' }) image!: string;
  @ApiProperty({ type: 'integer' }) cpuMillis!: number;
  @ApiProperty({ type: 'integer' }) memoryBytes!: number;
  @ApiProperty({
    type: 'integer',
    nullable: true,
    description:
      'What its data may fill of its memory, where the engine keeps all of it there: once it is full, writes are refused and reads go on.',
  })
  dataMemoryBytes!: number | null;
  @ApiProperty({ type: 'integer' }) diskBytes!: number;
  @ApiProperty({
    enum: DATABASE_STATES,
    description:
      'creating, restoring, starting, restarting, stopping, updating, resizing, rotating, switching and deleting are under way; a new database is restoring until it holds all of its backup; one that is switching moves to the data a restore in place brought beside it; the database keeps running while it rotates. After failed, start tries again.',
  })
  state!: string;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Why the last operation failed, when the state is failed.',
  })
  failure!: string | null;
  @ApiProperty({
    type: DatabaseUpdateDto,
    nullable: true,
    description: 'The newer image of its version, to apply with update. Null when it runs it.',
  })
  update!: DatabaseUpdateDto | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Why the last update was undone: the database runs the image it had before.',
  })
  updateFailure!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Why the last resize was undone: the database has the size it had before.',
  })
  resizeFailure!: string | null;
  @ApiProperty({
    description:
      'The rotation under way, or the last one, was asked after a leak: it refuses the old password first. An ordinary one under way can still be replaced by such a one.',
  })
  rotationImmediate!: boolean;
  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Why the last rotation of its password did not finish, with the applications concerned.',
  })
  rotationFailure!: string | null;
  @ApiProperty({
    type: RotationProblemDto,
    nullable: true,
    description: 'What `rotationFailure` says, as a code and a list.',
  })
  rotationProblem!: RotationProblemDto | null;
  @ApiProperty({
    description:
      'True while a rotation of its password waits for the end of a backup, since its engine (MongoDB) changes no login meanwhile. With `immediately`, the backup is cancelled instead.',
  })
  rotationWaits!: boolean;
  @ApiProperty({ description: 'Its name on the private network of its environment, for life.' })
  address!: string;
  @ApiProperty({ type: 'integer' }) port!: number;
  @ApiProperty({ type: DatabaseServerDto }) server!: DatabaseServerDto;
  @ApiProperty({ type: DatabaseContainerDto }) container!: DatabaseContainerDto;
  @ApiProperty({ type: DatabaseVolumeDto }) volume!: DatabaseVolumeDto;
  @ApiProperty({ type: DatabaseBackupsDto }) backup!: DatabaseBackupsDto;
  @ApiProperty({
    type: DatabaseRestoreDto,
    nullable: true,
    description: 'The last restore of the database, null when none was ever asked.',
  })
  restore!: DatabaseRestoreDto | null;
  @ApiProperty({
    type: [DatabaseServerDto],
    description:
      'Servers that may still run this database as it was before a restore in place, since they do not answer: applications there may still write to it. Its container is stopped there as soon as they are back.',
  })
  formerServers!: DatabaseServerDto[];
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;
}
export class OrganizationDatabaseDto extends DatabaseDto {
  @ApiProperty({ type: NamedRefDto }) project!: NamedRefDto;
  @ApiProperty({ type: NamedRefDto }) environment!: NamedRefDto;
}
export class OrganizationDatabaseListDto {
  @ApiProperty({
    type: [OrganizationDatabaseDto],
    description: 'Those this account may read, by name, at most 200.',
  })
  items!: OrganizationDatabaseDto[];
  @ApiProperty({ description: 'True when there are more than listed.' }) truncated!: boolean;
}
export class DatabaseListDto {
  @ApiProperty({ type: [DatabaseDto] }) items!: DatabaseDto[];
}

export function databaseDto(view: DatabaseView): DatabaseDto {
  const { database, place, observed, address, volume, backup, restore, formerServers } = view;
  const image = newerImage(database);
  return {
    id: database.id,
    name: database.name,
    engine: database.engine,
    major: database.major,
    image: database.image,
    cpuMillis: database.cpuMillis,
    memoryBytes: database.memoryBytes,
    dataMemoryBytes: dataMemoryBytes(database.engine, database.memoryBytes) ?? null,
    diskBytes: database.diskBytes,
    state: database.state,
    failure: database.failure,
    update: image === null ? null : { version: imageVersion(image) ?? database.major, image },
    updateFailure: database.updateFailure,
    resizeFailure: database.resizeFailure,
    rotationImmediate: database.rotationCuts,
    rotationFailure: database.rotationFailure,
    rotationProblem: database.rotationProblem && {
      ...database.rotationProblem,
      applications: [...database.rotationProblem.applications],
    },
    rotationWaits:
      database.state === 'rotating' &&
      backup.underway &&
      engineRuntime(database.engine).configuresAlone === true,
    address,
    port: engineRuntime(database.engine).port,
    server: { id: place.nodeId, name: place.nodeName },
    container: {
      name: place.container,
      state: observed?.state ?? null,
      stopReason: observed?.stopReason ?? null,
      observedAt: observed?.observedAt.toISOString() ?? null,
    },
    volume: {
      name: VOLUME_NAME,
      path: engineRuntime(database.engine).dataPath(database.major),
      usedBytes: volume.usedBytes,
      measuredAt: volume.measuredAt?.toISOString() ?? null,
      usage: volume.usedBytes === null ? null : usageLevel(volume.usedBytes, database.diskBytes),
    },
    backup: databaseBackupsDto(backup),
    restore: restore && {
      backupId: restore.backupId,
      inPlace: restore.inPlace,
      state: restore.state,
      failure: restore.failure,
      applications: (restore.applications ?? []).map((application) => ({ ...application })),
      createdAt: restore.createdAt.toISOString(),
      endedAt: restore.endedAt?.toISOString() ?? null,
    },
    formerServers: formerServers.map(({ id, name }) => ({ id, name })),
    createdAt: database.createdAt.toISOString(),
    updatedAt: database.updatedAt.toISOString(),
  };
}

export function organizationDatabaseDto(database: PlacedDatabase): OrganizationDatabaseDto {
  const { id, name, project } = database.environment;
  return Object.assign(databaseDto(database), {
    project: { id: project.id, name: project.name },
    environment: { id, name },
  });
}
