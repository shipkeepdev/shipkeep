import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { InvalidInputError, Secret } from '@shipkeep/domain';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

import { ApplicationDto } from '../../apps/interface/application.dto';
import type { RepositoryLaunch } from '../application/repository-launches';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SLUG = /^[a-z][a-z0-9-]{0,39}$/;
const SECRET_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
/** What the environment may hold is bounded by its quota; one application names no more than this. */
const MAX_SECRETS = 100;
/** Optional, but never null: an answer left out is not an answer given as nothing. */
const given = (_body: object, value: unknown): boolean => value !== undefined;

export class LaunchPathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) organizationId!: string;
}

export class NewProjectDto {
  @ApiProperty({ minLength: 1, maxLength: 320 }) @IsString() @Length(1, 320) name!: string;
  @ApiProperty({ minLength: 1, maxLength: 40, pattern: SLUG.source })
  @IsString()
  @MaxLength(40)
  @Matches(SLUG)
  slug!: string;
  @ApiPropertyOptional({
    enum: ['commit', 'pull_request'],
    default: 'pull_request',
    description: 'How Shipkeep writes to its repositories, this first shipkeep.yml included.',
  })
  @ValidateIf(given)
  @IsIn(['commit', 'pull_request'])
  gitWriteMode?: 'commit' | 'pull_request';
}

export class NewEnvironmentDto {
  @ApiProperty({ minLength: 1, maxLength: 40, pattern: SLUG.source })
  @IsString()
  @MaxLength(40)
  @Matches(SLUG)
  name!: string;
  @ApiPropertyOptional({
    default: true,
    description:
      'A push to the branch deploys. Otherwise the environment is protected: a push waits for an administrator.',
  })
  @ValidateIf(given)
  @IsBoolean()
  deployEachPush?: boolean;
}

export class LaunchSecretDto {
  @ApiProperty({ pattern: SECRET_NAME.source }) @Matches(SECRET_NAME) name!: string;
  @ApiProperty({ minLength: 1, maxLength: 65536, writeOnly: true, description: 'Never returned.' })
  @IsString()
  @Length(1, 65536)
  value!: string;
}

export class LaunchApplicationDto {
  @ApiProperty({
    description: "An installation of the organization's GitHub App that reaches the repository.",
  })
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  installationId!: number;
  @ApiProperty({ description: "GitHub's identifier of the repository." })
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  repositoryId!: number;
  @ApiPropertyOptional({
    maxLength: 255,
    description:
      "The branch whose pushes the application follows; the repository's default when absent.",
  })
  @ValidateIf(given)
  @IsString()
  @Length(1, 255)
  branch?: string;
  @ApiPropertyOptional({
    maxLength: 255,
    description: 'The directory of the application, from the root of the repository; empty for it.',
  })
  @ValidateIf(given)
  @IsString()
  @MaxLength(255)
  directory?: string;
  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    description:
      'The shipkeep.yml to write in that directory, as JSON (SPEC 2). Absent when it has one, which is used as it is.',
  })
  @ValidateIf(given)
  @IsObject()
  config?: Record<string, unknown>;
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'An existing project, or `newProject`: exactly one of them.',
  })
  @ValidateIf(given)
  @Length(36, 36)
  @Matches(UUID)
  projectId?: string;
  @ApiPropertyOptional({ type: NewProjectDto })
  @ValidateIf(given)
  @IsObject()
  @ValidateNested()
  @Type(() => NewProjectDto)
  newProject?: NewProjectDto;
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'An environment of the existing project, or `newEnvironment`: exactly one of them.',
  })
  @ValidateIf(given)
  @Length(36, 36)
  @Matches(UUID)
  environmentId?: string;
  @ApiPropertyOptional({ type: NewEnvironmentDto })
  @ValidateIf(given)
  @IsObject()
  @ValidateNested()
  @Type(() => NewEnvironmentDto)
  newEnvironment?: NewEnvironmentDto;
  @ApiPropertyOptional({
    type: [LaunchSecretDto],
    maxItems: MAX_SECRETS,
    description:
      'The values the environment does not have yet, among the secrets the configuration names. One it has is refused: it is changed on the environment.',
  })
  @ValidateIf(given)
  @IsArray()
  @ArrayMaxSize(MAX_SECRETS)
  @ValidateNested({ each: true })
  @Type(() => LaunchSecretDto)
  secrets?: LaunchSecretDto[];
}

export class LaunchedApplicationDto {
  @ApiProperty({
    type: ApplicationDto,
    description:
      '`repository.pendingFile` says whether its shipkeep.yml is still being written, was refused, or is in a pull request.',
  })
  application!: ApplicationDto;
  @ApiProperty({ format: 'uuid' }) projectId!: string;
  @ApiProperty({ format: 'uuid' }) environmentId!: string;
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'Null while its shipkeep.yml is being written, and when it was refused: nothing is deployed before a commit holds it.',
  })
  deploymentId!: string | null;
}

export class ChangePullRequestDto {
  @ApiProperty() number!: number;
  @ApiProperty() url!: string;
  @ApiProperty({
    enum: ['open', 'merged', 'closed'],
    description:
      'closed: without being merged. What runs keeps running, and it can be opened again.',
  })
  state!: string;
}

export class PendingConfigFileViewDto {
  @ApiProperty({
    enum: ['writing', 'refused', 'proposed'],
    description: 'As in `repository.pendingFile` of the application.',
  })
  state!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Why it was refused: a stable code.' })
  refusal!: string | null;
  @ApiProperty() branch!: string;
  @ApiProperty() configPath!: string;
  @ApiProperty({
    description:
      'The file, to add by hand when GitHub does not take it from Shipkeep: pushed to the branch, it deploys.',
  })
  text!: string;
  @ApiProperty({
    type: ChangePullRequestDto,
    nullable: true,
    description: 'The pull request that proposed it last, as GitHub has it now.',
  })
  pullRequest!: ChangePullRequestDto | null;
}

export function launchOf(body: LaunchApplicationDto): RepositoryLaunch {
  return {
    installationId: body.installationId,
    repositoryId: body.repositoryId,
    ...(body.branch === undefined ? {} : { branch: body.branch }),
    directory: body.directory ?? '',
    ...(body.config === undefined ? {} : { config: body.config }),
    secrets: (body.secrets ?? []).map(({ name, value }) => ({ name, value: new Secret(value) })),
    place: placeOf(body),
  };
}

function placeOf({
  projectId,
  newProject,
  environmentId,
  newEnvironment,
}: LaunchApplicationDto): RepositoryLaunch['place'] {
  const environment = newEnvironment && {
    name: newEnvironment.name,
    deployEachPush: newEnvironment.deployEachPush ?? true,
  };
  if (projectId !== undefined && !newProject) {
    if (environmentId !== undefined && !environment) return { projectId, environmentId };
    if (environmentId === undefined && environment) return { projectId, environment };
  }
  if (projectId === undefined && newProject && environmentId === undefined && environment)
    return {
      project: {
        name: newProject.name,
        slug: newProject.slug,
        ...(newProject.gitWriteMode ? { gitWriteMode: newProject.gitWriteMode } : {}),
      },
      environment,
    };
  throw new InvalidInputError(
    'invalid_launch_place',
    'Give a project or a new one, and an environment of that project or a new one: a new project only has new environments.',
  );
}
