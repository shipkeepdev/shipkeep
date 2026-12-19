import { Controller, Get, Param, Query, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';

import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { RequireTenant } from '../../identity/interface/route-access';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { OrganizationPathDto } from '../../organizations/interface/resource.dto';
import { DeploymentCommands } from '../application/deployment-commands';

import {
  organizationVolumeDto,
  OrganizationVolumeListDto,
  OrganizationVolumeQueryDto,
} from './organization-volume.dto';

/**
 * The volumes of an organization, for a server's page and the Overview (ADR 0038, section 9).
 * Session-only, like the server list.
 */
@ApiTags('fleet')
@ApiCookieAuth('session')
@Controller('organizations')
export class OrganizationVolumesController {
  constructor(private readonly deployments: DeploymentCommands) {}

  @Get(':organizationId/volumes')
  @RequireTenant('node.manage', 'organization')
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
    return { items: items.map(organizationVolumeDto), truncated };
  }
}
