import { Body, Controller, Get, HttpCode, Param, Post, Req, UseInterceptors } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiHeader,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';

import { AllowApiToken } from '../../identity/interface/api-token-access';
import { DurableIdempotency } from '../../identity/interface/durable-idempotency';
import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { AllowWhileSuspended, RequireTenant } from '../../identity/interface/route-access';
import { SessionHeaders } from '../../identity/interface/session-headers';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { ApplicationCommands } from '../application/application-commands';
import { ApplicationReplayInterceptor } from './application-replay.interceptor';
import { RepositoryConfigs } from '../application/repository-configs';
import { RepositoryConnections } from '../application/repository-connections';
import { RepositoryProposalQueries } from '../application/repository-proposals';
import { EnvironmentClone } from '../application/environment-clone';
import type { ApplicationTarget } from '../domain/application';

import {
  ApplicationDto,
  applicationDto,
  ApplicationEnvironmentPathDto,
  ApplicationListDto,
  ApplicationPathDto,
  ClonedEnvironmentDto,
  CloneEnvironmentDto,
  CreateApplicationDto,
  CreateGithubApplicationDto,
  DomainListDto,
  DomainReachListDto,
  OrganizationPathDto,
  RepositoryConfigChangeDto,
  RepositoryConfigDto,
  RepositoryConfigPreviewDto,
  RepositoryConnectionListDto,
  RepositoryProposalRequestDto,
  RepositoryProposalsDto,
  UpdateApplicationConfigDto,
  WrittenConfigChangeDto,
} from './application.dto';
import { ApiQuotaExempt } from '../../quotas/interface/api-quota-exempt';

const APPLICATIONS = ':organizationId/projects/:projectId/environments/:environmentId/applications';

/** Applications of an environment. Writes are idempotent by name and by configuration hash. */
@ApiTags('applications')
@ApiCookieAuth('session')
@IdentityAttemptLimit('api')
@Controller('organizations')
export class ApplicationController {
  constructor(
    private readonly applications: ApplicationCommands,
    private readonly environments: EnvironmentClone,
    private readonly repositoryConfigs: RepositoryConfigs,
    private readonly connections: RepositoryConnections,
    private readonly proposals: RepositoryProposalQueries,
  ) {}
  /**
   * A new environment with the same settings and a copy of each application's configuration, not
   * deployed and without domains (issue #257). Browser sessions only: it needs three permissions.
   */
  @Post(':organizationId/projects/:projectId/environments/:environmentId/clone')
  @HttpCode(201)
  // The source is read here; creating the environment and its applications is checked inside.
  @RequireTenant('environment.read', 'environment')
  @ApiCreatedResponse({ type: ClonedEnvironmentDto })
  async cloneEnvironment(
    @Req() request: IdentityRequest,
    @Param() path: ApplicationEnvironmentPathDto,
    @Body() body: CloneEnvironmentDto,
  ): Promise<ClonedEnvironmentDto> {
    const { environment, applications } = await this.environments.clone(
      resourceContext(request),
      target(path),
      body.name,
    );
    return {
      environmentId: environment.id,
      name: environment.name,
      applications: applications.map(applicationDto),
    };
  }

  @Get(APPLICATIONS)
  @RequireTenant('environment.read', 'environment')
  @AllowApiToken('environment.read')
  @ApiOkResponse({ type: ApplicationListDto })
  async listApplications(
    @Req() request: IdentityRequest,
    @Param() path: ApplicationEnvironmentPathDto,
  ): Promise<ApplicationListDto> {
    const items = await this.applications.list(resourceContext(request), target(path));
    return { items: items.map(applicationDto) };
  }

  @Post(APPLICATIONS)
  @HttpCode(201)
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  @ApiCreatedResponse({ type: ApplicationDto })
  async createApplication(
    @Req() request: IdentityRequest,
    @Param() path: ApplicationEnvironmentPathDto,
    @Body() body: CreateApplicationDto,
  ): Promise<ApplicationDto> {
    return applicationDto(
      await this.applications.create(resourceContext(request), target(path), body.config),
    );
  }

  @Post(`${APPLICATIONS}/github`)
  @HttpCode(201)
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  @ApiCreatedResponse({ type: ApplicationDto })
  async createGithubApplication(
    @Req() request: IdentityRequest,
    @Param() path: ApplicationEnvironmentPathDto,
    @Body() body: CreateGithubApplicationDto,
  ): Promise<ApplicationDto> {
    return applicationDto(
      await this.applications.createFromRepository(resourceContext(request), target(path), {
        installationId: body.installationId,
        repositoryId: body.repositoryId,
        branch: body.branch,
        configPath: body.configPath ?? 'shipkeep.yml',
      }),
    );
  }

  /**
   * The organization's Git applications and whether its GitHub App still reaches each (#844). For
   * owners, who connect and replace the App: it names applications of every environment.
   */
  @Get(':organizationId/github-app/applications')
  @RequireTenant('integration.manage', 'organization')
  @ApiOkResponse({ type: RepositoryConnectionListDto })
  async listRepositoryConnections(
    @Req() request: IdentityRequest,
    @Param() path: OrganizationPathDto,
  ): Promise<RepositoryConnectionListDto> {
    const { items, truncated } = await this.connections.list(
      resourceContext(request),
      path.organizationId,
    );
    return {
      items: items.map((item) => ({
        id: item.id,
        name: item.name,
        projectId: item.projectId,
        projectName: item.projectName,
        environmentId: item.environmentId,
        environmentName: item.environmentName,
        repository: item.repository,
        branch: item.branch,
        installationId: item.installationId,
        connected: item.connected,
      })),
      truncated,
    };
  }

  /**
   * Looks at a repository to deploy it without writing a `shipkeep.yml` first (ADR 0039). An API
   * token may look, for an assistant that writes the file in its user's own copy (ADR 0040); only a
   * browser session has Shipkeep write it.
   */
  @Post(':organizationId/repository-proposals')
  @HttpCode(200)
  // What deploying to the place of the body needs is checked inside.
  @RequireTenant('organization.read', 'organization')
  @AllowApiToken('organization.read')
  @ApiOkResponse({
    type: RepositoryProposalsDto,
    description:
      'What the repository holds and, for one of its applications, the shipkeep.yml proposed. Nothing is written.',
  })
  async proposeFromRepository(
    @Req() request: IdentityRequest,
    @Param() path: OrganizationPathDto,
    @Body() body: RepositoryProposalRequestDto,
  ): Promise<RepositoryProposalsDto> {
    const { projectId, environmentId, ...repository } = body;
    const { organizationId } = path;
    const { candidates, ...answer } = await this.proposals.propose(
      resourceContext(request),
      projectId === undefined
        ? { organizationId }
        : environmentId === undefined
          ? { organizationId, projectId }
          : { organizationId, projectId, environmentId },
      repository,
    );
    return {
      ...answer,
      candidates: candidates.map(({ directory, configured, language, dockerfiles }) => ({
        directory,
        configured,
        language,
        dockerfiles,
      })),
    };
  }

  /** Connects a Git application to the installation that reaches its repository now (#844). */
  @Post(`${APPLICATIONS}/:applicationId/repository/connect`)
  @HttpCode(200)
  @RequireTenant('deploy.run', 'environment')
  @SessionHeaders()
  @ApiOkResponse({ type: ApplicationDto })
  async connectRepository(
    @Req() request: IdentityRequest,
    @Param() path: ApplicationPathDto,
  ): Promise<ApplicationDto> {
    return applicationDto(
      await this.connections.reconnect(resourceContext(request), target(path), path.applicationId),
    );
  }

  @Get(`${APPLICATIONS}/:applicationId`)
  // A rollback reads its application: no quota stands in its way (ADR 0037).
  @ApiQuotaExempt()
  @RequireTenant('environment.read', 'environment')
  @AllowApiToken('environment.read')
  @ApiOkResponse({ type: ApplicationDto })
  async getApplication(
    @Req() request: IdentityRequest,
    @Param() path: ApplicationPathDto,
  ): Promise<ApplicationDto> {
    return applicationDto(
      await this.applications.get(resourceContext(request), target(path), path.applicationId),
    );
  }

  @Get(`${APPLICATIONS}/:applicationId/domains`)
  @RequireTenant('environment.read', 'environment')
  @AllowApiToken('environment.read')
  @ApiOkResponse({ type: DomainListDto })
  async listDomains(
    @Req() request: IdentityRequest,
    @Param() path: ApplicationPathDto,
  ): Promise<DomainListDto> {
    const items = await this.applications.domains(
      resourceContext(request),
      target(path),
      path.applicationId,
    );
    return {
      items: items.map(({ certificate, ...item }) => ({
        ...item,
        addresses: [...item.addresses],
        certificate: certificate
          ? {
              notAfter: certificate.notAfter.toISOString(),
              issuer: certificate.issuer,
              observedAt: certificate.observedAt.toISOString(),
            }
          : null,
      })),
    };
  }

  /** Whether each address answers from the internet, asked by the control plane (#973). */
  @Post(`${APPLICATIONS}/:applicationId/reachability`)
  @HttpCode(200)
  @RequireTenant('environment.read', 'environment')
  @IdentityAttemptLimit('reach')
  @ApiOkResponse({ type: DomainReachListDto })
  async checkReachability(
    @Req() request: IdentityRequest,
    @Param() path: ApplicationPathDto,
  ): Promise<DomainReachListDto> {
    const context = resourceContext(request);
    return { items: await this.applications.reach(context, target(path), path.applicationId) };
  }

  /** The shipkeep.yml of a Git application in its repository, and whether it runs it (#214). */
  @Get(`${APPLICATIONS}/:applicationId/repository-config`)
  @RequireTenant('environment.read', 'environment')
  @AllowApiToken('environment.read')
  @ApiOkResponse({ type: RepositoryConfigDto })
  async getRepositoryConfig(
    @Req() request: IdentityRequest,
    @Param() path: ApplicationPathDto,
  ): Promise<RepositoryConfigDto> {
    return this.repositoryConfigs.view(resourceContext(request), target(path), path.applicationId);
  }

  /** What a change of that file would write, before anything is written (#214). */
  @Post(`${APPLICATIONS}/:applicationId/repository-config/preview`)
  @HttpCode(200)
  @RequireTenant('deploy.run', 'environment')
  // A read: it writes nothing, so a suspended organization may still see a change (ADR 0037).
  @AllowWhileSuspended()
  @AllowApiToken('deploy.run')
  @ApiOkResponse({ type: RepositoryConfigPreviewDto })
  async previewRepositoryConfig(
    @Req() request: IdentityRequest,
    @Param() path: ApplicationPathDto,
    @Body() body: RepositoryConfigChangeDto,
  ): Promise<RepositoryConfigPreviewDto> {
    const preview = await this.repositoryConfigs.preview(
      resourceContext(request),
      target(path),
      path.applicationId,
      body.config,
      body.blobSha,
    );
    return { ...preview, diff: preview.diff.map((line) => ({ ...line })) };
  }

  /**
   * Writes a change of that file to the repository, as a pull request or a commit (#214). A
   * browser session only: it writes to GitHub with the organization's App. The change is a durable
   * operation (ADR 0036, #600): no transaction is held while GitHub is asked.
   */
  @Post(`${APPLICATIONS}/:applicationId/repository-config/changes`)
  @HttpCode(201)
  @RequireTenant('deploy.run', 'environment')
  @UseInterceptors(ApplicationReplayInterceptor)
  @DurableIdempotency()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      'Lowercase UUIDv4/v7, bound to the change it records. A retry with the same key and body is answered with what that change wrote, once recorded, and writes nothing again; the same key with another body is refused.',
  })
  @ApiCreatedResponse({ type: WrittenConfigChangeDto })
  async changeRepositoryConfig(
    @Req() request: IdentityRequest,
    @Param() path: ApplicationPathDto,
    @Body() body: RepositoryConfigChangeDto,
  ): Promise<WrittenConfigChangeDto> {
    return this.repositoryConfigs.change(
      resourceContext(request),
      target(path),
      path.applicationId,
      body.config,
      body.blobSha,
      request.durableReplay,
    );
  }

  @Post(`${APPLICATIONS}/:applicationId/config`)
  @HttpCode(200)
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  @ApiOkResponse({ type: ApplicationDto })
  async updateApplicationConfig(
    @Req() request: IdentityRequest,
    @Param() path: ApplicationPathDto,
    @Body() body: UpdateApplicationConfigDto,
  ): Promise<ApplicationDto> {
    return applicationDto(
      await this.applications.updateConfig(
        resourceContext(request),
        target(path),
        path.applicationId,
        body.expectedConfigSha,
        body.config,
      ),
    );
  }
}

function target(path: ApplicationEnvironmentPathDto): ApplicationTarget {
  return {
    organizationId: path.organizationId,
    projectId: path.projectId,
    environmentId: path.environmentId,
  };
}
