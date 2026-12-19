import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import { InvalidInputError, Secret } from '@shipkeep/domain';

import { AllowApiToken } from '../../identity/interface/api-token-access';
import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { RequireTenant } from '../../identity/interface/route-access';
import { SessionHeaders } from '../../identity/interface/session-headers';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { BackupTargetCommands } from '../application/backup-target-commands';
import { backupCredentials } from '../domain/backup-target';

import {
  BackupOrganizationPathDto,
  BackupTargetCreatedDto,
  BackupTargetDto,
  backupTargetDto,
  BackupTargetPathDto,
  BackupTargetsListDto,
  CreateBackupTargetDto,
  RemoveBackupTargetDto,
  UpdateBackupTargetDto,
} from './backup-target.dto';

const TARGETS = ':organizationId/backup-targets';

/**
 * Where an organization's backups go (ADR 0038, section 6). Changes take a browser session, never
 * an API token: whoever changes the default target decides where every later backup goes, and the
 * answer to a creation holds its recovery key. That answer has no encrypted retry either: a lost
 * one is settled by deleting the target and creating it again.
 */
@ApiTags('backups')
@ApiCookieAuth('session')
@IdentityAttemptLimit('api')
@Controller('organizations')
export class BackupTargetController {
  constructor(private readonly targets: BackupTargetCommands) {}

  @Get(TARGETS)
  @RequireTenant('organization.update', 'organization')
  @AllowApiToken('organization.update')
  @ApiBearerAuth('apiToken')
  @ApiOkResponse({ type: BackupTargetsListDto })
  async listBackupTargets(
    @Req() request: IdentityRequest,
    @Param() path: BackupOrganizationPathDto,
  ): Promise<BackupTargetsListDto> {
    const items = await this.targets.list(resourceContext(request), path.organizationId);
    return { items: items.map(backupTargetDto) };
  }

  /** Tests the bucket (15 seconds at most), then stores it and answers its recovery key, once. */
  @Post(TARGETS)
  @HttpCode(201)
  @RequireTenant('organization.update', 'organization')
  @SessionHeaders()
  @ApiCreatedResponse({ type: BackupTargetCreatedDto })
  async createBackupTarget(
    @Req() request: IdentityRequest,
    @Param() path: BackupOrganizationPathDto,
    @Body() body: CreateBackupTargetDto,
  ): Promise<BackupTargetCreatedDto> {
    const { target, recoveryKey } = await this.targets.create(
      resourceContext(request),
      path.organizationId,
      {
        name: body.name,
        endpoint: body.endpoint,
        region: body.region,
        bucket: body.bucket,
        prefix: body.prefix ?? '',
        pathStyle: body.pathStyle ?? true,
        retention: body.retention ?? 'shipkeep',
        credentials: backupCredentials(body.accessKeyId, new Secret(body.secretAccessKey)),
      },
    );
    return { target: backupTargetDto(target), recoveryKey: recoveryKey.expose() };
  }

  /** New credentials, or a change of retention, are tested first, as on creation. */
  @Post(`${TARGETS}/:targetId/settings`)
  @HttpCode(200)
  @RequireTenant('organization.update', 'organization')
  @SessionHeaders()
  @ApiOkResponse({ type: BackupTargetDto })
  async updateBackupTarget(
    @Req() request: IdentityRequest,
    @Param() path: BackupTargetPathDto,
    @Body() body: UpdateBackupTargetDto,
  ): Promise<BackupTargetDto> {
    const { accessKeyId, secretAccessKey } = body;
    if ((accessKeyId === undefined) !== (secretAccessKey === undefined))
      throw new InvalidInputError(
        'incomplete_backup_credentials',
        'Give the access key id and the secret access key together.',
      );
    return backupTargetDto(
      await this.targets.update(resourceContext(request), path.organizationId, path.targetId, {
        name: body.name,
        retention: body.retention,
        credentials:
          accessKeyId === undefined || secretAccessKey === undefined
            ? undefined
            : backupCredentials(accessKeyId, new Secret(secretAccessKey)),
      }),
    );
  }

  @Post(`${TARGETS}/:targetId/default`)
  @HttpCode(200)
  @RequireTenant('organization.update', 'organization')
  @SessionHeaders()
  @ApiOkResponse({ type: BackupTargetDto })
  async setDefaultBackupTarget(
    @Req() request: IdentityRequest,
    @Param() path: BackupTargetPathDto,
  ): Promise<BackupTargetDto> {
    return backupTargetDto(
      await this.targets.makeDefault(resourceContext(request), path.organizationId, path.targetId),
    );
  }

  /**
   * Removes the target and its stored identity; the objects in the bucket stay. From then on only
   * the recovery key reads the backups there.
   */
  @Post(`${TARGETS}/:targetId/remove`)
  @HttpCode(204)
  @RequireTenant('organization.update', 'organization')
  @SessionHeaders()
  @ApiNoContentResponse()
  async removeBackupTarget(
    @Req() request: IdentityRequest,
    @Param() path: BackupTargetPathDto,
    @Body() body: RemoveBackupTargetDto,
  ): Promise<void> {
    await this.targets.remove(
      resourceContext(request),
      path.organizationId,
      path.targetId,
      new Secret(body.confirmation),
    );
  }
}
