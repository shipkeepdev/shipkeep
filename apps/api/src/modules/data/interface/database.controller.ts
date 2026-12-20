import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';

import { AllowApiToken } from '../../identity/interface/api-token-access';
import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { RequireTenant } from '../../identity/interface/route-access';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { DatabaseCommands } from '../application/database-commands';
import type { DatabaseOperation, DatabaseTarget } from '../domain/database';

import {
  CreateDatabaseDto,
  DatabaseDto,
  databaseDto,
  DatabaseEnvironmentPathDto,
  DatabaseListDto,
  DatabasePathDto,
  RotatePasswordDto,
} from './database.dto';

const DATABASES = ':organizationId/projects/:projectId/environments/:environmentId/databases';
const DATABASE = `${DATABASES}/:databaseId`;

/** Managed databases (ADR 0038). No route returns a password, and none publishes a port. */
@ApiTags('databases')
@ApiCookieAuth('session')
@ApiBearerAuth('apiToken')
@IdentityAttemptLimit('api')
@Controller('organizations')
export class DatabaseController {
  constructor(private readonly databases: DatabaseCommands) {}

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

  private async operate(
    request: IdentityRequest,
    path: DatabasePathDto,
    operation: Exclude<DatabaseOperation, 'rotate'>,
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
