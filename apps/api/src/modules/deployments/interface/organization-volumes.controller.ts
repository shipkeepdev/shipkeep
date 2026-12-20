import { Controller, Get, Param, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiCookieAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';

import { AllowApiToken } from '../../identity/interface/api-token-access';
import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { RequireTenant } from '../../identity/interface/route-access';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { OrganizationPathDto } from '../../organizations/interface/resource.dto';
import { DeploymentCommands } from '../application/deployment-commands';
import { OrganizationVolumes } from '../application/organization-volumes';

import {
  ApplicationVolumeListDto,
  organizationVolumeDto,
  OrganizationVolumeListDto,
  OrganizationVolumeQueryDto,
} from './organization-volume.dto';

/**
 * The volumes of an organization, for a server's page and the Overview (ADR 0038, section 9).
 * Open to API tokens, so that the CLI names what a server holds before it removes it.
 */
@ApiTags('fleet')
@ApiCookieAuth('session')
@Controller('organizations')
export class OrganizationVolumesController {
  constructor(
    private readonly deployments: DeploymentCommands,
    private readonly volumes: OrganizationVolumes,
  ) {}

  @Get(':organizationId/volumes')
  @RequireTenant('node.manage', 'organization')
  @AllowApiToken('node.manage')
  @ApiBearerAuth('apiToken')
  @IdentityAttemptLimit('api')
  @ApiOkResponse({ type: OrganizationVolumeListDto })
  async listOrganizationVolumes(
    @Req() request: IdentityRequest,
    @Param() path: OrganizationPathDto,
    @Query() query: OrganizationVolumeQueryDto,
  ): Promise<OrganizationVolumeListDto> {
    const { items, truncated } = await this.deployments.volumesOfOrganization(
      resourceContext(request),
      path.organizationId,
      { nodeId: query.nodeId, usage: query.usage },
    );
    return { items: items.map((volume) => organizationVolumeDto(volume)), truncated };
  }

  /**
   * Those that applications mount, in every environment this account may read, for how their backups
   * stand. For a session alone: a token is for fewer.
   */
  @Get(':organizationId/application-volumes')
  @RequireTenant('organization.read', 'organization')
  @IdentityAttemptLimit('api')
  @ApiOkResponse({ type: ApplicationVolumeListDto })
  async listApplicationVolumes(
    @Req() request: IdentityRequest,
    @Param() path: OrganizationPathDto,
  ): Promise<ApplicationVolumeListDto> {
    const { items, truncated } = await this.volumes.mounted(
      resourceContext(request),
      path.organizationId,
    );
    return { items: items.map(organizationVolumeDto), truncated };
  }
}
