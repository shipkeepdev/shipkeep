import { Controller, Get, Param, Req } from '@nestjs/common';
import { ApiCookieAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';

import { AllowApiToken } from '../../identity/interface/api-token-access';
import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { RequireTenant } from '../../identity/interface/route-access';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { EnvironmentPathDto } from '../../organizations/interface/resource.dto';
import { EnvironmentMaps } from '../application/environment-maps';

import { EnvironmentMapDto, environmentMapDto } from './environment-map.dto';

/** The map of an environment (ADR 0045). */
@ApiTags('environments')
@ApiCookieAuth('session')
@IdentityAttemptLimit('api')
@Controller('organizations')
export class EnvironmentMapController {
  constructor(private readonly maps: EnvironmentMaps) {}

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
}
