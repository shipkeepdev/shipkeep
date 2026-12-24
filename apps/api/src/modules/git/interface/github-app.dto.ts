import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsInt, IsString, Length, Matches, Max, Min, ValidateIf } from 'class-validator';

import type { ListedGithubApp } from '../application/github-app-commands';
import type { StoredGithubApp } from '../application/ports';
import { type GithubAppMetadata, githubAppUrl } from '../domain/github-app';
import type { InstallationRead } from '../domain/github-webhook';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export class GitOrganizationPathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) organizationId!: string;
}

export class GithubAppPathDto extends GitOrganizationPathDto {
  @ApiProperty({ type: 'integer', description: 'The App’s identifier on GitHub.' })
  @Matches(/^[1-9][0-9]{0,14}$/)
  appId!: string;
}

export class StartGithubAppDto {
  @ApiProperty({
    enum: ['user', 'organization'],
    description: 'Create the App on the owner’s own GitHub account, or on a GitHub organization.',
  })
  @IsIn(['user', 'organization'])
  owner!: 'user' | 'organization';

  @ApiProperty({
    required: false,
    description: 'The GitHub organization, when `owner` is `organization`.',
    maxLength: 39,
  })
  @ValidateIf((body: StartGithubAppDto) => body.owner === 'organization')
  @IsString()
  @Length(1, 39)
  githubOrganization?: string;

  @ApiProperty({
    required: false,
    type: 'integer',
    minimum: 1,
    description:
      'The App in place that the new one replaces, with its `confirmation`. Without it, the new App comes beside the others.',
  })
  @ValidateIf(replaces)
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  replacesAppId?: number;

  @ApiProperty({
    required: false,
    maxLength: 2048,
    description:
      'Confirmation token for `github_app.replace` on that App (SPEC 3.6). Needed with `replacesAppId`.',
  })
  @ValidateIf(replaces)
  @IsString()
  @Length(1, 2048)
  confirmation?: string;
}

/** Both of what replaces an App, or neither: one alone is refused. */
function replaces(body: StartGithubAppDto): boolean {
  return body.replacesAppId !== undefined || body.confirmation !== undefined;
}

export class RemoveGithubAppDto {
  @ApiProperty({
    maxLength: 2048,
    description: 'Confirmation token for `github_app.remove` on this App (SPEC 3.6).',
  })
  @IsString()
  @Length(1, 2048)
  confirmation!: string;
}

export class GithubAppCreationDto {
  @ApiProperty({ description: 'Where the browser posts the manifest, as the `manifest` field.' })
  url!: string;

  @ApiProperty({ description: 'The App’s manifest, as JSON.' })
  manifest!: string;
}

export class CompleteGithubAppDto {
  @ApiProperty({ description: 'The code GitHub sent the browser back with.', maxLength: 128 })
  @IsString()
  @Length(1, 128)
  code!: string;

  @ApiProperty({ description: 'The state GitHub sent back, as the flow received it.' })
  @IsString()
  @Length(43, 43)
  state!: string;
}

export class GithubAppDto {
  @ApiProperty({ type: 'integer' }) appId!: number;
  @ApiProperty() slug!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ description: 'The GitHub account the App belongs to.' }) ownerLogin!: string;
  @ApiProperty({ description: 'The App’s page on GitHub.' }) url!: string;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}

/** The App a flow connected, and the one it replaced, whose credentials are erased. */
export class ConnectedGithubAppDto extends GithubAppDto {
  @ApiProperty({
    type: GithubAppDto,
    nullable: true,
    description: 'The App replaced: it still exists on GitHub, where its owner deletes it.',
  })
  replaced!: GithubAppDto | null;
}

export class CheckGithubInstallationDto {
  @ApiProperty({
    type: 'integer',
    minimum: 1,
    description: 'The `installation_id` GitHub sent the browser back with: GitHub is asked for it.',
  })
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  installationId!: number;
}

/** An installation of the App as GitHub answered for it just now. */
export class GithubInstallationDto {
  @ApiProperty({ type: 'integer' }) installationId!: number;
  @ApiProperty({ description: 'The GitHub account the App is installed on.' })
  accountLogin!: string;
  @ApiProperty({ enum: ['User', 'Organization'] }) accountType!: 'User' | 'Organization';
  @ApiProperty({ enum: ['all', 'selected'] }) repositorySelection!: 'all' | 'selected';
  @ApiProperty({ description: 'Whether GitHub suspends it: the App reaches nothing meanwhile.' })
  suspended!: boolean;
}

/** One of the organization's Apps, with where it is installed. */
export class InstalledGithubAppDto extends GithubAppDto {
  @ApiProperty({ type: [GithubInstallationDto], description: 'Oldest first.' })
  installations!: GithubInstallationDto[];
}

export class GithubAppStatusDto {
  @ApiProperty({
    type: GithubAppDto,
    nullable: true,
    deprecated: true,
    description: 'The oldest App, from when an organization had one only. Read `apps`.',
  })
  app!: GithubAppDto | null;

  @ApiProperty({
    type: [InstalledGithubAppDto],
    description: 'The organization’s Apps, oldest first: one for each GitHub account, at most 10.',
  })
  apps!: InstalledGithubAppDto[];
}

export function githubAppDto(app: GithubAppMetadata): GithubAppDto {
  return {
    appId: app.appId,
    slug: app.slug,
    name: app.name,
    ownerLogin: app.ownerLogin,
    url: githubAppUrl(app.slug),
    createdAt: app.createdAt.toISOString(),
  };
}

export function githubAppStatusDto(apps: readonly ListedGithubApp[]): GithubAppStatusDto {
  const oldest = apps.at(0);
  return {
    app: oldest ? githubAppDto(oldest) : null,
    apps: apps.map((app) =>
      Object.assign(new InstalledGithubAppDto(), githubAppDto(app), {
        installations: app.installations.map(githubInstallationDto),
      }),
    ),
  };
}

export function connectedGithubAppDto(stored: StoredGithubApp): ConnectedGithubAppDto {
  const replaced = stored.replaced ? githubAppDto(stored.replaced) : null;
  return Object.assign(new ConnectedGithubAppDto(), githubAppDto(stored.app), { replaced });
}

export function githubInstallationDto(
  read: Omit<InstallationRead, 'updatedAt'>,
): GithubInstallationDto {
  return {
    installationId: read.installationId,
    accountLogin: read.accountLogin,
    accountType: read.accountType,
    repositorySelection: read.repositorySelection,
    suspended: read.suspended,
  };
}

export class GithubRepositoryDto {
  @ApiProperty({ type: 'integer' }) installationId!: number;
  @ApiProperty({ type: 'integer' }) id!: number;
  @ApiProperty({ description: '`owner/name`.' }) fullName!: string;
  @ApiProperty() defaultBranch!: string;
  @ApiProperty() private!: boolean;
}

export class GithubRepositoriesDto {
  @ApiProperty({ type: [GithubRepositoryDto] }) repositories!: GithubRepositoryDto[];
  @ApiProperty({
    description: 'True when the listing stopped at 500 with pages or installations left.',
  })
  truncated!: boolean;

  @ApiProperty({
    type: [Number],
    description: 'Installations GitHub did not answer for: removed or suspended there meanwhile.',
  })
  unreachable!: number[];
}
