import { Controller, Get, Param, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';

import { AllowApiToken } from '../../identity/interface/api-token-access';
import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { RequireTenant } from '../../identity/interface/route-access';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { EnvironmentPathDto } from '../../organizations/interface/resource.dto';
import { EnvironmentMaps } from '../application/environment-maps';
import { ServerLosses } from '../application/server-losses';

import { EnvironmentMapDto, environmentMapDto } from './environment-map.dto';
import { MapServerPathDto, ServerLossDto, serverLossDto } from './server-loss.dto';

/** The map of an environment (ADR 0045). */
@ApiTags('environments')
@ApiCookieAuth('session')
@IdentityAttemptLimit('api')
@Controller('organizations')
export class EnvironmentMapController {
  constructor(
    private readonly maps: EnvironmentMaps,
    private readonly losses: ServerLosses,
  ) {}

  /** Its applications, its databases, what links them and the servers that hold them. */
  @Get(':organizationId/projects/:projectId/environments/:environmentId/map')
  @RequireTenant('environment.read', 'environment')
  @AllowApiToken('environment.read')
  @ApiOkResponse({ type: EnvironmentMapDto })
  async readEnvironmentMap(
    @Req() request: IdentityRequest,
    @Param() { organizationId, projectId, environmentId }: EnvironmentPathDto,
  ): Promise<EnvironmentMapDto> {
    const target = { organizationId, projectId, environmentId };
    return environmentMapDto(await this.maps.read(resourceContext(request), target));
  }

  /** What would stop, what would go on elsewhere and what would be lost without one of its servers. */
  @Get(':organizationId/projects/:projectId/environments/:environmentId/map/without/:nodeId')
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  @ApiOkResponse({ type: ServerLossDto })
  async readEnvironmentWithoutServer(
    @Req() request: IdentityRequest,
    @Param() { organizationId, projectId, environmentId, nodeId }: MapServerPathDto,
  ): Promise<ServerLossDto> {
    const target = { organizationId, projectId, environmentId };
    return serverLossDto(await this.losses.of(resourceContext(request), target, nodeId));
  }
}
