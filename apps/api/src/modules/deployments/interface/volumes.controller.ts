import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiCookieAuth,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Secret } from '@shipkeep/domain';

import { AllowApiToken } from '../../identity/interface/api-token-access';
import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { RequireTenant } from '../../identity/interface/route-access';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { EnvironmentPathDto } from '../../organizations/interface/resource.dto';
import { VolumeCommands } from '../application/volume-commands';

import {
  organizationVolumeDto,
  OrganizationVolumeListDto,
  RemoveVolumeDto,
  VolumePathDto,
  VolumeRemovalAskedDto,
} from './organization-volume.dto';

const VOLUMES = ':organizationId/projects/:projectId/environments/:environmentId/volumes';

/** The volumes of one environment, and the removal of one with its data (ADR 0038, section 8). */
@ApiTags('volumes')
@ApiCookieAuth('session')
@ApiBearerAuth('apiToken')
@IdentityAttemptLimit('api')
@Controller('organizations')
export class VolumesController {
  constructor(private readonly volumes: VolumeCommands) {}

  /** Those of its applications and databases, and those left by the ones deleted since. */
  @Get(VOLUMES)
  @RequireTenant('environment.read', 'environment')
  @AllowApiToken('environment.read')
  @ApiOkResponse({ type: OrganizationVolumeListDto })
  async listEnvironmentVolumes(
    @Req() request: IdentityRequest,
    @Param() path: EnvironmentPathDto,
  ): Promise<OrganizationVolumeListDto> {
    const { items, truncated } = await this.volumes.list(resourceContext(request), {
      organizationId: path.organizationId,
      projectId: path.projectId,
      environmentId: path.environmentId,
    });
    return { items: items.map((volume) => organizationVolumeDto(volume)), truncated };
  }

  /**
   * Destructive: deletes the volume's data on its server, on a confirmation token for
   * `volume.remove` (SPEC 3.6, rule 7). Answers once it is asked: the volume is listed with its
   * `removal` until the server answers, and is gone once the data is.
   */
  @Post(`${VOLUMES}/:volumeId/remove`)
  @HttpCode(202)
  @RequireTenant('volume.delete', 'environment')
  @AllowApiToken('volume.delete')
  @ApiAcceptedResponse({ type: VolumeRemovalAskedDto })
  async removeVolume(
    @Req() request: IdentityRequest,
    @Param() path: VolumePathDto,
    @Body() body: RemoveVolumeDto,
  ): Promise<VolumeRemovalAskedDto> {
    return this.volumes.remove(
      resourceContext(request),
      {
        organizationId: path.organizationId,
        projectId: path.projectId,
        environmentId: path.environmentId,
      },
      path.volumeId,
      new Secret(body.confirmation),
    );
  }
}
