import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Secret } from '@shipkeep/domain';

import { ApplicationPathDto } from '../../apps/interface/application.dto';
import { deploymentDto } from '../../deployments/interface/deployment.dto';
import { AllowApiToken } from '../../identity/interface/api-token-access';
import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { RequireTenant } from '../../identity/interface/route-access';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { type RestoredApplication, VolumeRestores } from '../application/volume-restores';

import {
  RestoreVolumesDto,
  applicationRestoreDto,
  ApplicationRestoreListDto,
  VolumesRestoringDto,
} from './volume-restore.dto';

const VOLUMES =
  ':organizationId/projects/:projectId/environments/:environmentId/applications/:applicationId/volumes';

/** The volumes of an application brought back from their backups (ADR 0038, section 7). */
@ApiTags('backups')
@ApiCookieAuth('session')
@ApiBearerAuth('apiToken')
@IdentityAttemptLimit('api')
@Controller('organizations')
export class VolumeRestoreController {
  constructor(private readonly restores: VolumeRestores) {}

  /**
   * Destructive: the application leaves the data it has for that of the backups, on a confirmation
   * token for `volume.restore` (SPEC 3.6, rule 7). What it wrote since each backup stays in its
   * previous volume, detached. It takes `deploy.run` as well. Answers once the deployment is queued.
   */
  @Post(`${VOLUMES}/restore`)
  @HttpCode(201)
  @RequireTenant('volume.delete', 'environment')
  @AllowApiToken('volume.delete')
  @ApiCreatedResponse({ type: VolumesRestoringDto })
  async restoreVolumes(
    @Req() request: IdentityRequest,
    @Param() path: ApplicationPathDto,
    @Body() { confirmation, volumes, serverId }: RestoreVolumesDto,
  ): Promise<VolumesRestoringDto> {
    const { deployment, restores } = await this.restores.restore(
      resourceContext(request),
      application(path),
      { volumes, serverId },
      new Secret(confirmation),
    );
    return { deployment: deploymentDto(deployment), restores: restores.map(applicationRestoreDto) };
  }

  @Get(`${VOLUMES}/restores`)
  @RequireTenant('environment.read', 'environment')
  @AllowApiToken('environment.read')
  @ApiOkResponse({ type: ApplicationRestoreListDto })
  async listVolumeRestores(
    @Req() request: IdentityRequest,
    @Param() path: ApplicationPathDto,
  ): Promise<ApplicationRestoreListDto> {
    const items = await this.restores.list(resourceContext(request), application(path));
    return { items: items.map(applicationRestoreDto) };
  }
}

function application({
  organizationId,
  projectId,
  environmentId,
  applicationId,
}: ApplicationPathDto): RestoredApplication {
  return { organizationId, projectId, environmentId, applicationId };
}
