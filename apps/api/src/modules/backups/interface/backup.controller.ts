import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Secret } from '@shipkeep/domain';

import { DatabaseEnvironmentPathDto, DatabasePathDto } from '../../data/interface/database.dto';
import { AllowApiToken } from '../../identity/interface/api-token-access';
import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { RequireTenant } from '../../identity/interface/route-access';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { BackupCommands } from '../application/backup-commands';
import { BackupSchedules } from '../application/backup-schedules';
import type { BackedUpDatabase } from '../application/ports';

import {
  BackupDto,
  backupDto,
  BackupListDto,
  BackupPathDto,
  EnvironmentBackupPathDto,
  EnvironmentBackupQueryDto,
  RemoveBackupDto,
  SetBackupScheduleDto,
} from './backup.dto';

const BACKUPS =
  ':organizationId/projects/:projectId/environments/:environmentId/databases/:databaseId/backups';
const BACKUP = `${BACKUPS}/:backupId`;
const ENVIRONMENT_BACKUPS = BACKUPS.replace('databases/:databaseId/', '');
const SCHEDULE = BACKUPS.replace(/backups$/, 'backup-schedule');

const PROTECTED =
  'backup_schedule_protected: changing or removing a schedule takes database.delete too, since it decides which backups are kept.';

/** Backups of managed databases (ADR 0038, section 6). No route returns an archive or a key. */
@ApiTags('backups')
@ApiCookieAuth('session')
@ApiBearerAuth('apiToken')
@IdentityAttemptLimit('api')
@Controller('organizations')
export class BackupController {
  constructor(
    private readonly backups: BackupCommands,
    private readonly schedules: BackupSchedules,
  ) {}

  @Get(BACKUPS)
  @RequireTenant('environment.read', 'environment')
  @AllowApiToken('environment.read')
  @ApiOkResponse({ type: BackupListDto })
  async listBackups(
    @Req() request: IdentityRequest,
    @Param() path: DatabasePathDto,
  ): Promise<BackupListDto> {
    const { items, truncated } = await this.backups.list(resourceContext(request), database(path));
    return { items: items.map(backupDto), truncated };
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

  /**
   * The latest backups of the environment, of databases and volumes, deleted or not. `subject` keeps
   * one kind. `deleted=true` keeps those that deleted ones left, which are of databases unless
   * `subject` says otherwise: the others do not count against them.
   */
  @Get(ENVIRONMENT_BACKUPS)
  @RequireTenant('environment.read', 'environment')
  @AllowApiToken('environment.read')
  @ApiOkResponse({ type: BackupListDto })
  async listEnvironmentBackups(
    @Req() request: IdentityRequest,
    @Param() { organizationId, projectId, environmentId }: DatabaseEnvironmentPathDto,
    @Query() { deleted, subject }: EnvironmentBackupQueryDto,
  ): Promise<BackupListDto> {
    const { items, truncated } = await this.backups.list(resourceContext(request), {
      organizationId,
      projectId,
      environmentId,
      subject: subject ?? (deleted ? 'database' : undefined),
      deleted: deleted !== undefined,
    });
    return { items: items.map(backupDto), truncated };
  }

  /**
   * Removes a backup of a database, and its archive when Shipkeep is the one that removes them. It
   * can be restored no more.
   */
  @Post(`${ENVIRONMENT_BACKUPS}/:backupId/remove`)
  @HttpCode(204)
  @RequireTenant('database.delete', 'environment')
  @AllowApiToken('database.delete')
  @ApiNoContentResponse()
  removeBackup(
    @Req() request: IdentityRequest,
    @Param() { organizationId, projectId, environmentId, backupId }: EnvironmentBackupPathDto,
    @Body() body: RemoveBackupDto,
  ): Promise<void> {
    return this.backups.remove(
      resourceContext(request),
      { organizationId, projectId, environmentId },
      'database',
      backupId,
      new Secret(body.confirmation),
    );
  }

  /**
   * Sets when the database is backed up. Changing it takes `database.delete` as well: 403
   * `backup_schedule_protected` otherwise. The same values again change nothing.
   */
  @Post(SCHEDULE)
  @HttpCode(204)
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  @ApiNoContentResponse()
  @ApiForbiddenResponse({ description: PROTECTED })
  setBackupSchedule(
    @Req() request: IdentityRequest,
    @Param() path: DatabasePathDto,
    @Body() body: SetBackupScheduleDto,
  ): Promise<void> {
    return this.schedules.set(resourceContext(request), database(path), body);
  }

  /**
   * Removes the schedule; the backups it made stay. It takes `database.delete` as well: 403
   * `backup_schedule_protected` otherwise.
   */
  @Post(`${SCHEDULE}/remove`)
  @HttpCode(204)
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  @ApiNoContentResponse()
  @ApiForbiddenResponse({ description: PROTECTED })
  removeBackupSchedule(
    @Req() request: IdentityRequest,
    @Param() path: DatabasePathDto,
  ): Promise<void> {
    return this.schedules.remove(resourceContext(request), database(path));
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
