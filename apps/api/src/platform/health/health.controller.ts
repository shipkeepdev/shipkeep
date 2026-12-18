import {
  Controller,
  Get,
  HttpStatus,
  NotFoundException,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';

import { AppConfig } from '../config/app-config';
import { PrismaService } from '../prisma/prisma.service';
import { AllowAnonymous } from '../http/allow-anonymous';

import { ComponentHealth } from './component-health';
import { ComponentHealthDto, HealthDto, ReadinessDto } from './health.dto';
import { MonitorToken } from './monitor-token';

/** Version of the control plane, stamped at build time (task M8.3); "dev" otherwise. */
export const API_VERSION = process.env['SHIPKEEP_VERSION'] ?? 'dev';

@ApiTags('health')
@Controller()
@AllowAnonymous()
export class HealthController {
  private readonly monitor: MonitorToken;

  constructor(
    private readonly prisma: PrismaService,
    private readonly components: ComponentHealth,
    config: AppConfig,
  ) {
    this.monitor = new MonitorToken(config.get('SHIPKEEP_MONITOR_TOKEN'));
  }

  /** Liveness: the process is up. Never touches the database. */
  @Get('health')
  @ApiOkResponse({ type: HealthDto })
  health(): HealthDto {
    return { status: 'ok', version: API_VERSION };
  }

  /** Readiness: the process can serve requests, including database access. */
  @Get('ready')
  @ApiOkResponse({ type: ReadinessDto })
  @ApiServiceUnavailableResponse({ description: 'A dependency is unavailable (problem details).' })
  async ready(): Promise<ReadinessDto> {
    const database = await this.prisma.ping();
    if (!database) {
      throw new ServiceUnavailableException('database unavailable');
    }
    return { status: 'ok', checks: { database: 'ok' } };
  }

  /**
   * Each dependency's state, for an external monitor (ADR 0037). It answers the monitoring token
   * only, and does not exist without one: the same 404 as an unknown route.
   */
  @Get('health/components')
  @ApiOperation({
    summary: "The state of each of the control plane's dependencies, for an external monitor",
    description:
      'Send `Authorization: Bearer` and the token of the `SHIPKEEP_MONITOR_TOKEN` setting. Without that setting, the route does not exist.',
  })
  @ApiOkResponse({ type: ComponentHealthDto, description: 'Every component is ok.' })
  @ApiServiceUnavailableResponse({
    type: ComponentHealthDto,
    description: 'At least one component is failing.',
  })
  @ApiUnauthorizedResponse({
    description: 'No monitoring token, or another one (problem details).',
  })
  @ApiNotFoundResponse({ description: 'The installation sets no monitoring token.' })
  async componentHealth(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ComponentHealthDto> {
    // Every Authorization header, in order: a request with two of them is refused.
    const authorization: string[] = [];
    for (let index = 0; index + 1 < request.rawHeaders.length; index += 2)
      if (request.rawHeaders[index]?.toLowerCase() === 'authorization')
        authorization.push(request.rawHeaders[index + 1] ?? '');
    const access = this.monitor.access(authorization);
    if (access === 'off') throw new NotFoundException();
    if (access === 'refused') {
      response.setHeader('WWW-Authenticate', 'Bearer');
      throw new UnauthorizedException();
    }
    const components = await this.components.check();
    const failing = Object.values(components).includes('failing');
    // A monitor that reads the status only still alerts.
    response.status(failing ? HttpStatus.SERVICE_UNAVAILABLE : HttpStatus.OK);
    return { status: failing ? 'failing' : 'ok', components };
  }
}

export { HttpStatus };
