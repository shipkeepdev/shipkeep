import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Secret } from '@shipkeep/domain';

import { BackupPathDto, EnvironmentBackupPathDto } from '../../backups/interface/backup.dto';
import { AllowApiToken } from '../../identity/interface/api-token-access';
import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { RequireTenant } from '../../identity/interface/route-access';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { OrganizationPathDto } from '../../organizations/interface/resource.dto';
import { DatabaseCommands, databaseView } from '../application/database-commands';
import { DatabaseDeletion } from '../application/database-deletion';
import { DatabaseRestores } from '../application/database-restores';
import { OrganizationDatabases } from '../application/organization-databases';
import type { DatabaseOperation, DatabaseTarget } from '../domain/database';

import {
  CreateDatabaseDto,
  DatabaseDto,
  DatabaseDeletionDto,
  databaseDto,
  DatabaseEnvironmentPathDto,
  DatabaseListDto,
  DatabasePathDto,
  organizationDatabaseDto,
  OrganizationDatabaseListDto,
  EngineListDto,
  engineListDto,
  RestoreBackupDto,
  RestoreInPlaceDto,
  DeleteDatabaseDto,
  ResizeDatabaseDto,
  RotatePasswordDto,
} from './database.dto';

const DATABASES = ':organizationId/projects/:projectId/environments/:environmentId/databases';
const DATABASE = `${DATABASES}/:databaseId`;
const ENGINES = DATABASES.replace(/databases$/, 'database-engines');
const BACKUP = DATABASES.replace(/databases$/, 'backups/:backupId');

/** Managed databases (ADR 0038). No route returns a password, and none publishes a port. */
@ApiTags('databases')
@ApiCookieAuth('session')
@ApiBearerAuth('apiToken')
@IdentityAttemptLimit('api')
@Controller('organizations')
export class DatabaseController {
  constructor(
    private readonly databases: DatabaseCommands,
    private readonly restores: DatabaseRestores,
    private readonly deletion: DatabaseDeletion,
    private readonly organization: OrganizationDatabases,
  ) {}

  /** Of every environment this account may read. For a session alone: a token is for fewer. */
  @Get(':organizationId/databases')
  @RequireTenant('organization.read', 'organization')
  @ApiOkResponse({ type: OrganizationDatabaseListDto })
  async listOrganizationDatabases(
    @Req() request: IdentityRequest,
    @Param() path: OrganizationPathDto,
  ): Promise<OrganizationDatabaseListDto> {
    const { items, truncated } = await this.organization.list(
      resourceContext(request),
      path.organizationId,
    );
    return { items: items.map(organizationDatabaseDto), truncated };
  }

  @Get(DATABASES)
  @RequireTenant('environment.read', 'environment')
  @AllowApiToken('environment.read')
  @ApiOkResponse({ type: DatabaseListDto })
  async listDatabases(
    @Req() request: IdentityRequest,
    @Param() path: DatabaseEnvironmentPathDto,
  ): Promise<DatabaseListDto> {
    const items = await this.databases.list(resourceContext(request), target(path));
    return { items: items.map(databaseDto) };
  }

  /** The engines and the versions a database can be created with. */
  @Get(ENGINES)
  @RequireTenant('environment.read', 'environment')
  @AllowApiToken('environment.read')
  @ApiOkResponse({ type: EngineListDto })
  listEngines(@Param() _path: DatabaseEnvironmentPathDto): EngineListDto {
    return engineListDto();
  }

  @Get(DATABASE)
  @RequireTenant('environment.read', 'environment')
  @AllowApiToken('environment.read')
  @ApiOkResponse({ type: DatabaseDto })
  async getDatabase(
    @Req() request: IdentityRequest,
    @Param() path: DatabasePathDto,
  ): Promise<DatabaseDto> {
    return databaseDto(
      await this.databases.get(resourceContext(request), target(path), path.databaseId),
    );
  }

  /** Answers once the database is recorded and placed; its server creates it afterwards. */
  @Post(DATABASES)
  @HttpCode(201)
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  @ApiCreatedResponse({ type: DatabaseDto })
  async createDatabase(
    @Req() request: IdentityRequest,
    @Param() path: DatabaseEnvironmentPathDto,
    @Body() body: CreateDatabaseDto,
  ): Promise<DatabaseDto> {
    return databaseDto(await this.databases.create(resourceContext(request), target(path), body));
  }

  /**
   * Restores a backup into a new database. Nothing is replaced, so nothing is confirmed. Answers
   * once it is recorded and placed; its server creates and fills it afterwards.
   */
  @Post(`${BACKUP}/restore`)
  @HttpCode(201)
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  @ApiCreatedResponse({ type: DatabaseDto })
  async restoreBackup(
    @Req() request: IdentityRequest,
    @Param() path: EnvironmentBackupPathDto,
    @Body() body: RestoreBackupDto,
  ): Promise<DatabaseDto> {
    const { stored, zone } = await this.restores.intoNew(
      resourceContext(request),
      target(path),
      path.backupId,
      body,
    );
    return databaseDto(databaseView(stored, zone));
  }

  /**
   * Restores one of its backups in place of a database, which goes on until the restored data can
   * take over. Answers once it is recorded.
   */
  @Post(`${DATABASE}/backups/:backupId/restore`)
  @HttpCode(202)
  @RequireTenant('database.delete', 'environment')
  @AllowApiToken('database.delete')
  @ApiAcceptedResponse({ type: DatabaseDto })
  async restoreInPlace(
    @Req() request: IdentityRequest,
    @Param() path: BackupPathDto,
    @Body() { confirmation, serverId, leavingBehind }: RestoreInPlaceDto,
  ): Promise<DatabaseDto> {
    const context = resourceContext(request);
    const { databaseId, backupId } = path;
    await this.restores.inPlace(context, { ...target(path), databaseId }, backupId, {
      confirmation: new Secret(confirmation),
      ...(serverId === undefined ? {} : { serverId }),
      ...(leavingBehind === undefined ? {} : { leavingBehind }),
    });
    return databaseDto(await this.databases.get(context, target(path), databaseId));
  }

  @Post(`${DATABASE}/start`)
  @HttpCode(200)
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  @ApiOkResponse({ type: DatabaseDto })
  startDatabase(
    @Req() request: IdentityRequest,
    @Param() path: DatabasePathDto,
  ): Promise<DatabaseDto> {
    return this.operate(request, path, 'start');
  }

  @Post(`${DATABASE}/stop`)
  @HttpCode(200)
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  @ApiOkResponse({ type: DatabaseDto })
  stopDatabase(
    @Req() request: IdentityRequest,
    @Param() path: DatabasePathDto,
  ): Promise<DatabaseDto> {
    return this.operate(request, path, 'stop');
  }

  @Post(`${DATABASE}/restart`)
  @HttpCode(200)
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  @ApiOkResponse({ type: DatabaseDto })
  restartDatabase(
    @Req() request: IdentityRequest,
    @Param() path: DatabasePathDto,
  ): Promise<DatabaseDto> {
    return this.operate(request, path, 'restart');
  }

  /** Replaces its container with the newer image, on the same volume: its connections are cut. */
  @Post(`${DATABASE}/update`)
  @HttpCode(200)
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  @ApiOkResponse({ type: DatabaseDto })
  updateDatabase(
    @Req() request: IdentityRequest,
    @Param() path: DatabasePathDto,
  ): Promise<DatabaseDto> {
    return this.operate(request, path, 'update');
  }

  /**
   * Gives the database another size, on its server. Another CPU or memory makes its container again,
   * on the same volume: its connections are cut, and it comes back as it was when it does not run so.
   * Another disk changes what its server keeps for it, and nothing stops.
   */
  @Post(`${DATABASE}/resize`)
  @HttpCode(200)
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  @ApiOkResponse({ type: DatabaseDto })
  async resizeDatabase(
    @Req() request: IdentityRequest,
    @Param() path: DatabasePathDto,
    @Body() { cpuMillis, memoryBytes, diskBytes }: ResizeDatabaseDto,
  ): Promise<DatabaseDto> {
    return databaseDto(
      await this.databases.resize(resourceContext(request), target(path), path.databaseId, {
        ...(cpuMillis === undefined ? {} : { cpuMillis }),
        ...(memoryBytes === undefined ? {} : { memoryBytes }),
        ...(diskBytes === undefined ? {} : { diskBytes }),
      }),
    );
  }

  /**
   * Gives the database a new password and deploys the applications that use it again. The old one
   * works until none of them has it, unless `immediately` is set.
   */
  @Post(`${DATABASE}/rotate-password`)
  @HttpCode(200)
  @RequireTenant('deploy.run', 'environment')
  @AllowApiToken('deploy.run')
  @ApiOkResponse({ type: DatabaseDto })
  async rotateDatabasePassword(
    @Req() request: IdentityRequest,
    @Param() path: DatabasePathDto,
    @Body() { immediately }: RotatePasswordDto,
  ): Promise<DatabaseDto> {
    return databaseDto(
      await this.databases.rotate(
        resourceContext(request),
        target(path),
        path.databaseId,
        immediately === true,
      ),
    );
  }

  /**
   * Destructive: deletes the database **with its data**, on a confirmation token for
   * `database.delete` (SPEC 3.6, rule 7). Its backups outlive it. Answers once its server is
   * asked: the database is `deleting` until the data is gone, then it is not found.
   */
  @Post(`${DATABASE}/delete`)
  @HttpCode(202)
  @RequireTenant('database.delete', 'environment')
  @AllowApiToken('database.delete')
  @ApiAcceptedResponse({ type: DatabaseDeletionDto })
  async deleteDatabase(
    @Req() request: IdentityRequest,
    @Param() path: DatabasePathDto,
    @Body() { confirmation }: DeleteDatabaseDto,
  ): Promise<DatabaseDeletionDto> {
    const deletesData = await this.deletion.delete(
      resourceContext(request),
      target(path),
      path.databaseId,
      new Secret(confirmation),
    );
    return { deletesData };
  }

  private async operate(
    request: IdentityRequest,
    path: DatabasePathDto,
    operation: Exclude<DatabaseOperation, 'resize' | 'rotate' | 'delete'>,
  ): Promise<DatabaseDto> {
    return databaseDto(
      await this.databases.operate(
        resourceContext(request),
        target(path),
        path.databaseId,
        operation,
      ),
    );
  }
}

function target({
  organizationId,
  projectId,
  environmentId,
}: DatabaseEnvironmentPathDto): DatabaseTarget {
  return { organizationId, projectId, environmentId };
}
