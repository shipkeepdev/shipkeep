import { Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';

import { DatabasePathDto } from '../../data/interface/database.dto';
import { AllowApiToken } from '../../identity/interface/api-token-access';
import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { RequireTenant } from '../../identity/interface/route-access';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { BackupCommands } from '../application/backup-commands';
import type { BackedUpDatabase } from '../application/ports';

import { BackupDto, backupDto, BackupListDto, BackupPathDto } from './backup.dto';

const BACKUPS =
  ':organizationId/projects/:projectId/environments/:environmentId/databases/:databaseId/backups';
const BACKUP = `${BACKUPS}/:backupId`;

/** Backups of a managed database (ADR 0038, section 6). No route returns an archive or a key. */
@ApiTags('backups')
@ApiCookieAuth('session')
@ApiBearerAuth('apiToken')
@IdentityAttemptLimit('api')
@Controller('organizations')
export class BackupController {
  constructor(private readonly backups: BackupCommands) {}

  @Get(BACKUPS)
  @RequireTenant('environment.read', 'environment')
  @AllowApiToken('environment.read')
  @ApiOkResponse({ type: BackupListDto })
  async listBackups(
    @Req() request: IdentityRequest,
    @Param() path: DatabasePathDto,
  ): Promise<BackupListDto> {
    const items = await this.backups.list(resourceContext(request), database(path));
    return { items: items.map(backupDto) };
  }

  @Get(BACKUP)
  @RequireTenant('environment.read', 'environment')
  @AllowApiToken('environment.read')
  @ApiOkResponse({ type: BackupDto })
  async getBackup(
    @Req() request: IdentityRequest,
    @Param() path: BackupPathDto,
  ): Promise<BackupDto> {
    return backupDto(
      await this.backups.get(resourceContext(request), database(path), path.backupId),
    );
  }

  /** Answers once the backup is recorded; the database's server makes it afterwards. */
  @Post(BACKUPS)
  @HttpCode(201)
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  @ApiCreatedResponse({ type: BackupDto })
  async createBackup(
    @Req() request: IdentityRequest,
    @Param() path: DatabasePathDto,
  ): Promise<BackupDto> {
    return backupDto(await this.backups.create(resourceContext(request), database(path)));
  }

  @Post(`${BACKUP}/cancel`)
  @HttpCode(200)
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  @ApiOkResponse({ type: BackupDto })
  async cancelBackup(
    @Req() request: IdentityRequest,
    @Param() path: BackupPathDto,
  ): Promise<BackupDto> {
    return backupDto(
      await this.backups.cancel(resourceContext(request), database(path), path.backupId),
    );
  }
}

function database({
  organizationId,
  projectId,
  environmentId,
  databaseId,
}: DatabasePathDto): BackedUpDatabase {
  return { organizationId, projectId, environmentId, databaseId };
}
