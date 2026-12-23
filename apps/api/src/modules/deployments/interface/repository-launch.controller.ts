import { Body, Controller, Get, HttpCode, Param, Post, Req, UseInterceptors } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiHeader,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';

import { ApplicationReplayInterceptor } from '../../apps/interface/application-replay.interceptor';
import { applicationDto, ApplicationPathDto } from '../../apps/interface/application.dto';
import { DurableIdempotency } from '../../identity/interface/durable-idempotency';
import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { RequireTenant } from '../../identity/interface/route-access';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import type { Launched } from '../application/repository-launch-operation';
import { RepositoryLaunchRetry } from '../application/repository-launch-retry';
import { RepositoryLaunches } from '../application/repository-launches';

import {
  LaunchApplicationDto,
  LaunchedApplicationDto,
  launchOf,
  LaunchPathDto,
  PendingConfigFileViewDto,
} from './repository-launch.dto';

const CREATION =
  ':organizationId/projects/:projectId/environments/:environmentId/applications/:applicationId/repository-config/creation';

/** One-click deployment from a repository (ADR 0039). */
@ApiTags('applications')
@ApiCookieAuth('session')
@IdentityAttemptLimit('api')
@Controller('organizations')
export class RepositoryLaunchController {
  constructor(
    private readonly launches: RepositoryLaunches,
    private readonly retry: RepositoryLaunchRetry,
  ) {}

  /**
   * Creates an application from a repository, with its project, its environment, its secrets and its
   * first `shipkeep.yml` where they are missing, and deploys it. Browser sessions only: it writes to
   * GitHub with the organization's App.
   */
  @Post(':organizationId/repository-applications')
  @HttpCode(201)
  // `project.create`, `environment.create` and `deploy.run`, as the body needs, are checked inside.
  @RequireTenant('organization.read', 'organization')
  @UseInterceptors(ApplicationReplayInterceptor)
  @DurableIdempotency()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      'Lowercase UUIDv4/v7, bound to the shipkeep.yml it writes. A retry with the same key and body answers the application the first request created, and writes nothing again; the same key with another body is refused.',
  })
  @ApiCreatedResponse({ type: LaunchedApplicationDto })
  async launchApplication(
    @Req() request: IdentityRequest,
    @Param() path: LaunchPathDto,
    @Body() body: LaunchApplicationDto,
  ): Promise<LaunchedApplicationDto> {
    return launchedDto(
      await this.launches.launch(
        resourceContext(request),
        path.organizationId,
        launchOf(body),
        request.durableReplay,
      ),
    );
  }

  /** The application's first shipkeep.yml, while its branch does not hold it. */
  @Get(CREATION)
  @RequireTenant('environment.read', 'environment')
  @ApiOkResponse({ type: PendingConfigFileViewDto })
  async getPendingConfigFile(
    @Req() request: IdentityRequest,
    @Param() path: ApplicationPathDto,
  ): Promise<PendingConfigFileViewDto> {
    const { applicationId, organizationId, projectId, environmentId } = path;
    return this.retry.view(
      resourceContext(request),
      { organizationId, projectId, environmentId },
      applicationId,
    );
  }

  /**
   * Writes that file again, after GitHub refused it or its pull request was closed. When the branch
   * holds one by now, it is used as it is and its commit is deployed.
   */
  @Post(CREATION)
  @HttpCode(201)
  @RequireTenant('deploy.run', 'environment')
  @UseInterceptors(ApplicationReplayInterceptor)
  @DurableIdempotency()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description:
      'Lowercase UUIDv4/v7, bound to the shipkeep.yml it writes. A retry with the same key writes nothing again.',
  })
  @ApiCreatedResponse({ type: LaunchedApplicationDto })
  async writePendingConfigFile(
    @Req() request: IdentityRequest,
    @Param() path: ApplicationPathDto,
  ): Promise<LaunchedApplicationDto> {
    const { applicationId, organizationId, projectId, environmentId } = path;
    return launchedDto(
      await this.retry.again(
        resourceContext(request),
        { organizationId, projectId, environmentId },
        applicationId,
        request.durableReplay,
      ),
    );
  }
}

function launchedDto({ application, deploymentId }: Launched): LaunchedApplicationDto {
  return {
    application: applicationDto(application),
    projectId: application.projectId,
    environmentId: application.environmentId,
    deploymentId,
  };
}
