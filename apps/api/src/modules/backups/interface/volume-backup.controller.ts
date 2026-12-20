import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Secret } from '@shipkeep/domain';

import { VolumePathDto } from '../../deployments/interface/organization-volume.dto';
import { AllowApiToken } from '../../identity/interface/api-token-access';
import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { RequireTenant } from '../../identity/interface/route-access';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { BackupCommands } from '../application/backup-commands';
import type { BackedUpVolume } from '../application/ports';

import { BackupDto, backupDto, BackupListDto, EnvironmentBackupPathDto } from './backup.dto';
import {
  CreateVolumeBackupDto,
  RemoveVolumeBackupDto,
  VolumeBackupPathDto,
} from './volume-backup.dto';

const ENVIRONMENT = ':organizationId/projects/:projectId/environments/:environmentId';
const BACKUPS = `${ENVIRONMENT}/volumes/:volumeId/backups`;
const BACKUP = `${BACKUPS}/:backupId`;

/**
 * Backups of applications' volumes (ADR 0038, section 6). Their schedules are in the configuration
 * of each application (`volumes[].backup`). No route returns an archive or a key.
 */
@ApiTags('backups')
@ApiCookieAuth('session')
@ApiBearerAuth('apiToken')
@IdentityAttemptLimit('api')
@Controller('organizations')
export class VolumeBackupController {
  constructor(private readonly backups: BackupCommands) {}

  @Get(BACKUPS)
  @RequireTenant('environment.read', 'environment')
  @AllowApiToken('environment.read')
  @ApiOkResponse({ type: BackupListDto })
  async listVolumeBackups(
    @Req() request: IdentityRequest,
    @Param() path: VolumePathDto,
  ): Promise<BackupListDto> {
    const { items, truncated } = await this.backups.list(resourceContext(request), volume(path));
    return { items: items.map(backupDto), truncated };
  }

  @Get(BACKUP)
  @RequireTenant('environment.read', 'environment')
  @AllowApiToken('environment.read')
  @ApiOkResponse({ type: BackupDto })
  async getVolumeBackup(
    @Req() request: IdentityRequest,
    @Param() path: VolumeBackupPathDto,
  ): Promise<BackupDto> {
    return backupDto(await this.backups.get(resourceContext(request), volume(path), path.backupId));
  }

  /** Answers once the backup is recorded; the volume's server makes it afterwards. */
  @Post(BACKUPS)
  @HttpCode(201)
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  @ApiCreatedResponse({ type: BackupDto })
  async createVolumeBackup(
    @Req() request: IdentityRequest,
    @Param() path: VolumePathDto,
    @Body() { pause }: CreateVolumeBackupDto,
  ): Promise<BackupDto> {
    return backupDto(
      await this.backups.createOfVolume(resourceContext(request), volume(path), pause),
    );
  }

  @Post(`${BACKUP}/cancel`)
  @HttpCode(200)
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  @ApiOkResponse({ type: BackupDto })
  async cancelVolumeBackup(
    @Req() request: IdentityRequest,
    @Param() path: VolumeBackupPathDto,
  ): Promise<BackupDto> {
    return backupDto(
      await this.backups.cancel(resourceContext(request), volume(path), path.backupId),
    );
  }

  /**
   * Removes a backup of a volume, deleted or not, and its archive when Shipkeep is the one that
   * removes them. It can be restored no more.
   */
  @Post(`${ENVIRONMENT}/volume-backups/:backupId/remove`)
  @HttpCode(204)
  @RequireTenant('volume.delete', 'environment')
  @AllowApiToken('volume.delete')
  @ApiNoContentResponse()
  removeVolumeBackup(
    @Req() request: IdentityRequest,
    @Param() { organizationId, projectId, environmentId, backupId }: EnvironmentBackupPathDto,
    @Body() body: RemoveVolumeBackupDto,
  ): Promise<void> {
    return this.backups.remove(
      resourceContext(request),
      { organizationId, projectId, environmentId },
      'volume',
      backupId,
      new Secret(body.confirmation),
    );
  }
}

function volume({
  organizationId,
  projectId,
  environmentId,
  volumeId,
}: VolumePathDto): BackedUpVolume {
  return { organizationId, projectId, environmentId, volumeId };
}
