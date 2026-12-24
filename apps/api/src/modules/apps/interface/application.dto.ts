import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

import { WEB_PORTS, type WebPort } from '../../fleet/domain/web-reach';
import type { Application, ApplicationRepository, DomainReach } from '../domain/application';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** Validates a property when one of these is in the body, null included. */
const given =
  (...names: string[]) =>
  (body: object): boolean =>
    names.some((name) => (body as Record<string, unknown>)[name] !== undefined);

export class ApplicationEnvironmentPathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) organizationId!: string;
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) projectId!: string;
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) environmentId!: string;
}
export class ApplicationPathDto extends ApplicationEnvironmentPathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) applicationId!: string;
}

const CONFIG_DESCRIPTION =
  'The shipkeep.yml document as JSON (SPEC 2), validated against the schema. Only build.type image is accepted here: an application built from its repository is created from it. Secrets are listed by name; values are set through the secrets API.';

export class CreateApplicationDto {
  @ApiProperty({ type: 'object', additionalProperties: true, description: CONFIG_DESCRIPTION })
  @IsObject()
  config!: Record<string, unknown>;
}
export class CreateGithubApplicationDto {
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
  @ApiProperty({ maxLength: 255, description: 'The branch whose pushes the application follows.' })
  @IsString()
  @MaxLength(255)
  branch!: string;
  @ApiPropertyOptional({
    maxLength: 255,
    default: 'shipkeep.yml',
    description:
      'Where shipkeep.yml is in the repository: a relative path to a .yml or .yaml file.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  configPath?: string;
}

/** A first shipkeep.yml that the followed branch does not hold yet (ADR 0039). */
export class PendingConfigFileDto {
  @ApiProperty({
    enum: ['writing', 'refused', 'proposed'],
    description:
      'writing: GitHub has not answered yet. refused: it was not written, and the application cannot be deployed until it is. proposed: it is in a pull request, whose commit is the one deployed; a push to the branch deploys nothing until it is merged.',
  })
  state!: string;
  @ApiProperty({ type: String, nullable: true, description: 'Why it was refused: a stable code.' })
  refusal!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The pull request that proposed it last.',
  })
  pullRequestUrl!: string | null;
}

export class ApplicationRepositoryDto {
  @ApiProperty() installationId!: number;
  @ApiProperty() repositoryId!: number;
  @ApiProperty({ description: '`owner/name`, as GitHub names the repository.' }) fullName!: string;
  @ApiProperty() branch!: string;
  @ApiProperty() configPath!: string;
  @ApiProperty({
    pattern: '^[0-9a-f]{40}$',
    description: 'The commit the configuration was last read from.',
  })
  commitSha!: string;
  @ApiProperty({
    type: PendingConfigFileDto,
    nullable: true,
    description: 'Null once the branch holds shipkeep.yml, as for an application created from it.',
  })
  pendingFile!: PendingConfigFileDto | null;
}

export class OrganizationPathDto {
  @ApiProperty({ format: 'uuid' }) @Length(36, 36) @Matches(UUID) organizationId!: string;
}

export class RepositoryProposalRequestDto {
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
    description: "The repository's default branch when absent.",
  })
  @ValidateIf(given('branch'))
  @IsString()
  @Length(1, 255)
  branch?: string;
  @ApiPropertyOptional({
    maxLength: 255,
    description: 'The directory of the application, from the root of the repository; empty for it.',
  })
  @ValidateIf(given('directory'))
  @IsString()
  @MaxLength(255)
  directory?: string;
  @ApiPropertyOptional({
    maxLength: 255,
    description: 'One of the Dockerfiles of that directory, when it has several.',
  })
  @ValidateIf(given('dockerfile'))
  @IsString()
  @Length(1, 255)
  dockerfile?: string;
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Where the application will go: `deploy.run` is needed on the environment given with it, or `environment.create` in the project when it is given alone. Without both, `project.create` is.',
  })
  @ValidateIf(given('projectId', 'environmentId'))
  @Length(36, 36)
  @Matches(UUID)
  projectId?: string;
  @ApiPropertyOptional({ format: 'uuid' })
  @ValidateIf(given('environmentId'))
  @Length(36, 36)
  @Matches(UUID)
  environmentId?: string;
}

/** An application found in a repository (ADR 0039). */
export class RepositoryCandidateDto {
  @ApiProperty({ description: 'From the root of the repository, empty for the root.' })
  directory!: string;
  @ApiProperty({ description: 'It has a shipkeep.yml, which is used as it is.' })
  configured!: boolean;
  @ApiProperty({ type: String, nullable: true, description: 'What it would be built as.' })
  language!: string | null;
  @ApiProperty({ type: [String], description: 'Its Dockerfiles, from its directory; 5 at most.' })
  dockerfiles!: readonly string[];
}

export class RepositoryProposedBuildDto {
  @ApiProperty({ enum: ['dockerfile', 'railpack'] }) type!: 'dockerfile' | 'railpack';
  @ApiPropertyOptional() context?: string;
  @ApiPropertyOptional() dockerfile?: string;
}

/** What was found for one application. What is not known is empty, to be asked. */
export class RepositoryProposalDto {
  @ApiProperty() name!: string;
  @ApiProperty({ description: 'Where its shipkeep.yml goes.' }) configPath!: string;
  @ApiProperty({
    type: RepositoryProposedBuildDto,
    nullable: true,
    description: 'Null when it has no Dockerfile and its language is not proposed yet.',
  })
  build!: RepositoryProposedBuildDto | null;
  @ApiProperty({
    type: [String],
    description: 'The Dockerfiles to choose from, when none is the obvious one.',
  })
  dockerfiles!: readonly string[];
  @ApiProperty({ type: String, nullable: true }) language!: string | null;
  @ApiProperty({
    type: [Number],
    description: 'One is proposed, several are a choice, none is a question.',
  })
  ports!: readonly number[];
  @ApiProperty({ description: 'Whether `env.PORT` goes with `run.port`.' }) portVariable!: boolean;
  @ApiProperty({ description: 'Nothing says how it starts: `run.command` is to be asked.' })
  commandUnknown!: boolean;
  @ApiProperty({
    type: [String],
    description: 'The names in the example of its environment, never their values.',
  })
  variables!: readonly string[];
  @ApiProperty({ type: [String], description: 'The paths its image keeps data at.' })
  volumes!: readonly string[];
  @ApiProperty({ description: 'Names and paths that shipkeep.yml cannot hold.' }) leftOut!: number;
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description: 'The shipkeep.yml proposed, as JSON (SPEC 2), without what is still to be asked.',
  })
  config!: object;
}

export class RepositoryProposalsDto {
  @ApiProperty({ description: '`owner/name`.' }) repository!: string;
  @ApiProperty() branch!: string;
  @ApiProperty({
    pattern: '^[0-9a-f]{40}$',
    description: 'The head of the branch: everything was read at this commit.',
  })
  commitSha!: string;
  @ApiProperty({
    description:
      'False when the repository is too large to be listed: only its root was looked at.',
  })
  whole!: boolean;
  @ApiProperty({
    type: [RepositoryCandidateDto],
    description: 'At most 20, the nearest to the root first.',
  })
  candidates!: readonly RepositoryCandidateDto[];
  @ApiProperty({ description: 'Applications found beyond those.' }) leftOut!: number;
  @ApiProperty({ description: 'A Compose file was seen, which nothing deploys yet.' })
  compose!: boolean;
  @ApiProperty({
    type: RepositoryProposalDto,
    nullable: true,
    description:
      'For the directory asked for, or the only application. Null when there is a choice to make, nothing to propose, or a shipkeep.yml already.',
  })
  proposal!: RepositoryProposalDto | null;
}

/** A Git application, and whether the organization's GitHub App still reaches it (#844). */
export class RepositoryConnectionDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ format: 'uuid' }) projectId!: string;
  @ApiProperty() projectName!: string;
  @ApiProperty({ format: 'uuid' }) environmentId!: string;
  @ApiProperty() environmentName!: string;
  @ApiProperty({ description: '`owner/name`.' }) repository!: string;
  @ApiProperty() branch!: string;
  @ApiProperty({
    type: 'integer',
    description: 'The GitHub App’s installation it is reached through, in place or gone.',
  })
  installationId!: number;
  @ApiProperty({
    description:
      'False when its installation is gone: it keeps running, and is connected again to deploy from its repository.',
  })
  connected!: boolean;
}

export class RepositoryConnectionListDto {
  @ApiProperty({
    type: [RepositoryConnectionDto],
    description: 'At most 500, those to connect again first.',
  })
  items!: RepositoryConnectionDto[];
  @ApiProperty({ description: 'True when the list stopped at 500.' }) truncated!: boolean;
}

export class UpdateApplicationConfigDto extends CreateApplicationDto {
  @ApiProperty({ pattern: SHA256.source, description: 'configSha of the configuration edited.' })
  @Matches(SHA256)
  expectedConfigSha!: string;
}

export class ApplicationDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ enum: ['image', 'git'] }) source!: string;
  @ApiProperty({
    type: ApplicationRepositoryDto,
    nullable: true,
    description:
      "With source git: the repository whose shipkeep.yml is the application's configuration.",
  })
  repository!: ApplicationRepositoryDto | null;
  @ApiProperty({ type: 'object', additionalProperties: true }) config!: object;
  @ApiProperty({ pattern: SHA256.source }) configSha!: string;
  @ApiProperty({ type: String, nullable: true }) createdBy!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;
}
export class ApplicationListDto {
  @ApiProperty({ type: [ApplicationDto] }) items!: ApplicationDto[];
}

export class CloneEnvironmentDto {
  @ApiProperty({ description: 'Name of the new environment (same rules as for creation).' })
  @IsString()
  @MaxLength(64)
  name!: string;
}
export class ClonedEnvironmentDto {
  @ApiProperty({ format: 'uuid' }) environmentId!: string;
  @ApiProperty() name!: string;
  @ApiProperty({
    type: [ApplicationDto],
    description: 'The copied applications: not deployed, without domains.',
  })
  applications!: ApplicationDto[];
}

export class DomainCertificateDto {
  @ApiProperty({ format: 'date-time', description: 'When the certificate expires.' })
  notAfter!: string;
  @ApiProperty({ description: "The issuer's common name, or its organization, at most 64 bytes." })
  issuer!: string;
  @ApiProperty({ format: 'date-time', description: 'When a node last read it.' })
  observedAt!: string;
}

export class DomainDto {
  @ApiProperty() hostname!: string;
  @ApiProperty({
    description:
      'An address that `auto_domain` gives the application on a server that runs it, and that ' +
      'its configuration does not list.',
  })
  automatic!: boolean;
  @ApiProperty({ description: 'False for a test address, which is served in plain HTTP.' })
  https!: boolean;
  @ApiProperty({
    enum: ['public', 'private', 'none', 'unknown'],
    description:
      'public: resolves to public addresses. private: only to non-public ones. none: no record. unknown: the lookup failed.',
  })
  status!: string;
  @ApiProperty({ type: [String], description: 'Public addresses only.' }) addresses!: string[];
  @ApiProperty({
    enum: ['serving', 'partial', 'elsewhere', 'not_running', 'unknown'],
    description:
      'Whether the answers reach a server running the application, compared with the public ' +
      'addresses administrators declared for its nodes. serving: every answer is such a server. ' +
      'partial: only some answers are. elsewhere: none is, or there is no record. not_running: ' +
      'no reachable server runs the application. unknown: the lookup failed, or a server running ' +
      'it has no declared address.',
  })
  match!: string;
  @ApiProperty({
    type: DomainCertificateDto,
    nullable: true,
    description:
      'The certificate the servers running the application serve for the name: of the readings ' +
      'nodes reported in the last hour, the one that expires first. Null while none was read, ' +
      'for instance before the first certificate is issued.',
  })
  certificate!: DomainCertificateDto | null;
}
export class DomainListDto {
  @ApiProperty({ type: [DomainDto] }) items!: DomainDto[];
}

export class DomainReachDto {
  @ApiProperty() hostname!: string;
  @ApiProperty({
    enum: ['answers', 'closed', 'unknown', 'not_asked'],
    description:
      'answers: the control plane got a connection. closed: a port the address needs lets nobody ' +
      "in, usually because of the server's firewall or its provider's. unknown: nothing could be " +
      'learned. not_asked: the name does not point at a server running the application, or only ' +
      "at the control plane's own machine.",
  })
  state!: DomainReach['state'];
  @ApiProperty({ type: 'array', items: { type: 'integer', enum: [...WEB_PORTS] } })
  closedPorts!: readonly WebPort[];
}
export class DomainReachListDto {
  @ApiProperty({ type: [DomainReachDto] }) items!: readonly DomainReachDto[];
}

export function applicationDto(application: Application): ApplicationDto {
  return {
    id: application.id,
    name: application.name,
    source: application.source,
    repository: application.repository ? repositoryDto(application.repository) : null,
    config: application.config,
    configSha: application.configSha,
    createdBy: application.createdBy,
    createdAt: application.createdAt.toISOString(),
    updatedAt: application.updatedAt.toISOString(),
  };
}

function repositoryDto({
  pending,
  ...repository
}: ApplicationRepository): ApplicationRepositoryDto {
  return {
    ...repository,
    pendingFile: pending
      ? {
          state: pending.state,
          refusal: pending.refusal,
          pullRequestUrl:
            pending.pullRequest === null
              ? null
              : `https://github.com/${repository.fullName}/pull/${String(pending.pullRequest)}`,
        }
      : null,
  };
}

const BLOB = /^[0-9a-f]{40}$/;

/** A Git application's shipkeep.yml in its repository, and whether it runs it (#214). */
export class RepositoryConfigDto {
  @ApiProperty({ description: "The repository's current owner/name." }) fullName!: string;
  @ApiProperty() branch!: string;
  @ApiProperty() configPath!: string;
  @ApiProperty({ pattern: BLOB.source, description: "The branch's head, where the file was read." })
  commitSha!: string;
  @ApiProperty({
    pattern: BLOB.source,
    description: "The file's blob: a change names it, so that it applies to this text only.",
  })
  blobSha!: string;
  @ApiProperty({ description: 'The file as the repository holds it.' }) text!: string;
  @ApiProperty({
    pattern: BLOB.source,
    description: "The commit the application's configuration was last read from.",
  })
  appliedCommitSha!: string;
  @ApiProperty({ description: 'Whether the file is a valid configuration for this application.' })
  valid!: boolean;
  @ApiProperty({ description: "Whether the application's configuration is the file's." })
  applied!: boolean;
}

/** A change of a Git application's shipkeep.yml, to preview (#214). */
export class RepositoryConfigChangeDto {
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description:
      'The whole shipkeep.yml document as JSON (SPEC 2), validated against the schema, with the same name. The file keeps its comments and order where the document does not change it.',
  })
  @IsObject()
  config!: Record<string, unknown>;
  @ApiProperty({
    pattern: BLOB.source,
    description:
      'blobSha of the file the change was made against. Another one answers 409 config_file_changed.',
  })
  @Matches(BLOB)
  blobSha!: string;
}

export class DiffLineDto {
  @ApiProperty({ enum: ['same', 'removed', 'added', 'skipped'] }) kind!:
    'same' | 'removed' | 'added' | 'skipped';
  @ApiPropertyOptional({ description: 'The line, without its line break; not for skipped.' })
  text?: string;
  @ApiPropertyOptional({ description: 'Unchanged lines left out; skipped only.' })
  count?: number;
}

/** Where a change of a Git application's shipkeep.yml went (#214). */
export class WrittenConfigChangeDto {
  @ApiProperty({
    enum: ['commit', 'pull_request'],
    description: "A commit on the application's branch, or a pull request into it.",
  })
  via!: 'commit' | 'pull_request';
  @ApiProperty({ pattern: BLOB.source, description: 'The commit that holds the change.' })
  commitSha!: string;
  @ApiProperty({ description: "The commit's or the pull request's page on GitHub." }) url!: string;
  @ApiPropertyOptional({ description: 'The pull request, with via pull_request.' })
  number?: number;
  @ApiPropertyOptional({ description: "The pull request's branch, with via pull_request." })
  branch?: string;
}

/** What a change would write (#214). */
export class RepositoryConfigPreviewDto {
  @ApiProperty() fullName!: string;
  @ApiProperty() branch!: string;
  @ApiProperty() configPath!: string;
  @ApiProperty({ pattern: BLOB.source }) commitSha!: string;
  @ApiProperty({ pattern: BLOB.source }) blobSha!: string;
  @ApiProperty({ description: 'The file as the repository holds it.' }) text!: string;
  @ApiProperty({ description: 'The file with the change.' }) changedText!: string;
  @ApiProperty({ type: [DiffLineDto], description: 'Its changed lines, with three around each.' })
  diff!: DiffLineDto[];
  @ApiProperty({
    enum: ['commit', 'pull_request'],
    description: "How writing it goes: the project's gitWriteMode.",
  })
  writeMode!: 'commit' | 'pull_request';
}
