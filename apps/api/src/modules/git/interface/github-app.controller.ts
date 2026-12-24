import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Secret } from '@shipkeep/domain';

import { AllowApiToken } from '../../identity/interface/api-token-access';
import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { RequireTenant } from '../../identity/interface/route-access';
import { SessionHeaders } from '../../identity/interface/session-headers';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { GithubAppCommands } from '../application/github-app-commands';
import { GithubInstallations } from '../application/github-installations';
import { GithubRepositories } from '../application/github-repositories';

import {
  CheckGithubInstallationDto,
  CompleteGithubAppDto,
  ConnectedGithubAppDto,
  connectedGithubAppDto,
  GithubAppCreationDto,
  GithubAppPathDto,
  githubAppStatusDto,
  GithubAppStatusDto,
  GithubInstallationDto,
  githubInstallationDto,
  GithubRepositoriesDto,
  GitOrganizationPathDto,
  RemoveGithubAppDto,
  StartGithubAppDto,
} from './github-app.dto';

const APP = ':organizationId/github-app';

/**
 * An organization's GitHub Apps (ADR 0031, ADR 0042). Creating one, replacing it, removing it and
 * coming back from its installation are browser flows of an owner, so they take a session only,
 * never an API token.
 */
@ApiTags('git')
@ApiCookieAuth('session')
@IdentityAttemptLimit('api')
@Controller('organizations')
export class GithubAppController {
  constructor(
    private readonly apps: GithubAppCommands,
    private readonly repositories: GithubRepositories,
    private readonly installations: GithubInstallations,
  ) {}

  @Get(`${APP}/repositories`)
  @RequireTenant('organization.read', 'organization')
  @AllowApiToken('organization.read')
  @ApiOkResponse({ type: GithubRepositoriesDto })
  listGithubRepositories(
    @Req() request: IdentityRequest,
    @Param() path: GitOrganizationPathDto,
  ): Promise<GithubRepositoriesDto> {
    return this.repositories.list(resourceContext(request), path.organizationId);
  }

  @Get(APP)
  @RequireTenant('organization.read', 'organization')
  @AllowApiToken('organization.read')
  @ApiOkResponse({ type: GithubAppStatusDto })
  async getGithubApp(
    @Req() request: IdentityRequest,
    @Param() path: GitOrganizationPathDto,
  ): Promise<GithubAppStatusDto> {
    return githubAppStatusDto(await this.apps.list(resourceContext(request), path.organizationId));
  }

  @Post(`${APP}/manifests`)
  @HttpCode(201)
  @RequireTenant('integration.manage', 'organization')
  @SessionHeaders()
  @ApiCreatedResponse({ type: GithubAppCreationDto })
  startGithubApp(
    @Req() request: IdentityRequest,
    @Param() path: GitOrganizationPathDto,
    @Body() body: StartGithubAppDto,
  ): Promise<GithubAppCreationDto> {
    return this.apps.start(resourceContext(request), path.organizationId, {
      githubOrganization: body.owner === 'organization' ? body.githubOrganization : undefined,
      replaces:
        body.confirmation === undefined || body.replacesAppId === undefined
          ? undefined
          : { appId: body.replacesAppId, confirmation: new Secret(body.confirmation) },
    });
  }

  /**
   * Where GitHub sends an owner back after installing the App or changing its repositories (#844).
   * The identifier in that URL can be anyone's: GitHub is asked, and only its answer is recorded.
   */
  @Post(`${APP}/installations`)
  @HttpCode(200)
  @RequireTenant('integration.manage', 'organization')
  @SessionHeaders()
  @ApiOkResponse({ type: GithubInstallationDto })
  async checkGithubInstallation(
    @Req() request: IdentityRequest,
    @Param() path: GitOrganizationPathDto,
    @Body() body: CheckGithubInstallationDto,
  ): Promise<GithubInstallationDto> {
    return githubInstallationDto(
      await this.installations.check(
        resourceContext(request),
        path.organizationId,
        body.installationId,
      ),
    );
  }

  @Post(APP)
  @HttpCode(201)
  @RequireTenant('integration.manage', 'organization')
  @SessionHeaders()
  @ApiCreatedResponse({ type: ConnectedGithubAppDto })
  async completeGithubApp(
    @Req() request: IdentityRequest,
    @Param() path: GitOrganizationPathDto,
    @Body() body: CompleteGithubAppDto,
  ): Promise<ConnectedGithubAppDto> {
    return connectedGithubAppDto(
      await this.apps.complete(resourceContext(request), path.organizationId, {
        code: body.code,
        state: body.state,
      }),
    );
  }

  /** Erases the App's key and secrets here, with its name typed; it stays on GitHub. */
  @Post(`${APP}/:appId/remove`)
  @HttpCode(204)
  @RequireTenant('integration.manage', 'organization')
  @SessionHeaders()
  @ApiNoContentResponse()
  async removeGithubApp(
    @Req() request: IdentityRequest,
    @Param() path: GithubAppPathDto,
    @Body() body: RemoveGithubAppDto,
  ): Promise<void> {
    await this.apps.remove(
      resourceContext(request),
      path.organizationId,
      Number(path.appId),
      new Secret(body.confirmation),
    );
  }
}
