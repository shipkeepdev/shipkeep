import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiHeader,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Secret } from '@shipkeep/domain';

import { AppConfig } from '../../../platform/config/app-config';
import { AllowServerCredential } from '../../../platform/http/allow-anonymous';
import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { factorInput } from '../../identity/interface/mfa.dto';
import { RequireTenant } from '../../identity/interface/route-access';
import {
  clientIp,
  type IdentityRequest,
  resourceContext,
} from '../../identity/interface/session-http';
import { PairingRequests } from '../application/pairing-requests';
import { ServerPairings } from '../application/server-pairings';
import { publicPeerAddress } from '../domain/node-address';

import { FleetOrganizationPathDto } from './fleet-administration.dto';
import { gatewayAddress } from '../../../platform/config/gateway-address';
import {
  AcceptServerDto,
  PairingAnswerDto,
  PairingCodeDto,
  PairingCodeResultDto,
  PairingJoinTokenDto,
  PairingProgressDto,
  PairingSecretDto,
  PresentServerDto,
  ServerPairingDto,
  serverPairingDto,
  ServerPairingOpenedDto,
  serverPairingOpenedDto,
  ServerPairingPathDto,
  ServerPresentedDto,
} from './server-pairing.dto';

/** The administrator's side of adding a server (ADR 0043). Sessions only. */
@ApiTags('fleet')
@ApiCookieAuth('session')
@Controller('organizations')
export class ServerPairingController {
  constructor(
    private readonly pairings: ServerPairings,
    private readonly config: AppConfig,
  ) {}

  /** Opens a pairing for an hour, and answers what the command to run on the server carries. */
  @Post(':organizationId/server-pairings')
  @HttpCode(201)
  @RequireTenant('node.manage', 'organization')
  @IdentityAttemptLimit('api')
  @ApiHeader({ name: 'Origin', required: true })
  @ApiHeader({ name: 'X-Shipkeep-CSRF', required: true })
  @ApiCreatedResponse({ type: ServerPairingOpenedDto })
  async openServerPairing(
    @Req() request: IdentityRequest,
    @Param() path: FleetOrganizationPathDto,
  ): Promise<ServerPairingOpenedDto> {
    return serverPairingOpenedDto(
      await this.pairings.open(resourceContext(request), path.organizationId),
      gatewayAddress(this.config),
    );
  }

  /** The servers that presented themselves, without the codes their terminals show. */
  @Get(':organizationId/server-pairings/:pairingId')
  @RequireTenant('node.manage', 'organization')
  @IdentityAttemptLimit('api')
  @ApiOkResponse({ type: ServerPairingDto })
  async readServerPairing(
    @Req() request: IdentityRequest,
    @Param() path: ServerPairingPathDto,
  ): Promise<ServerPairingDto> {
    return serverPairingDto(
      await this.pairings.read(resourceContext(request), path.organizationId, path.pairingId),
      new Date(),
    );
  }

  /** Which server the code of a terminal designates, before accepting it. */
  @Post(':organizationId/server-pairings/:pairingId/code')
  @HttpCode(200)
  @RequireTenant('node.manage', 'organization')
  @IdentityAttemptLimit('api')
  @ApiHeader({ name: 'Origin', required: true })
  @ApiHeader({ name: 'X-Shipkeep-CSRF', required: true })
  @ApiOkResponse({ type: PairingCodeResultDto })
  async designateServer(
    @Req() request: IdentityRequest,
    @Param() path: ServerPairingPathDto,
    @Body() body: PairingCodeDto,
  ): Promise<PairingCodeResultDto> {
    const result = await this.pairings.designate(
      resourceContext(request),
      path.organizationId,
      path.pairingId,
      body.code,
    );
    return result.outcome === 'wrong'
      ? { outcome: 'wrong', serverId: null, attemptsLeft: result.attemptsLeft }
      : { outcome: 'found', serverId: result.server.id, attemptsLeft: null };
  }

  /**
   * Accepts the server the code designates, with the password and the second factor, as for a join
   * token: it will receive applications and their secrets. The others are refused.
   */
  @Post(':organizationId/server-pairings/:pairingId/accept')
  @HttpCode(200)
  @RequireTenant('node.manage', 'organization')
  @IdentityAttemptLimit('token')
  @ApiHeader({ name: 'Origin', required: true })
  @ApiHeader({ name: 'X-Shipkeep-CSRF', required: true })
  @ApiOkResponse({ type: PairingCodeResultDto })
  async acceptServer(
    @Req() request: IdentityRequest,
    @Param() path: ServerPairingPathDto,
    @Body() body: AcceptServerDto,
  ): Promise<PairingCodeResultDto> {
    const { code, name, publicAddress } = body;
    const result = await this.pairings.accept(
      resourceContext(request),
      path.organizationId,
      path.pairingId,
      { code, name, publicAddress },
      new Secret(body.password),
      factorInput(body),
    );
    return result.outcome === 'wrong'
      ? { outcome: 'wrong', serverId: null, attemptsLeft: result.attemptsLeft }
      : { outcome: 'found', serverId: result.server.id, attemptsLeft: null };
  }

  /** Refuses every server of a pairing and ends it; one accepted by mistake is refused too. */
  @Post(':organizationId/server-pairings/:pairingId/refuse')
  @HttpCode(204)
  @RequireTenant('node.manage', 'organization')
  @IdentityAttemptLimit('api')
  @ApiHeader({ name: 'Origin', required: true })
  @ApiHeader({ name: 'X-Shipkeep-CSRF', required: true })
  @ApiNoContentResponse()
  async refuseServerPairing(
    @Req() request: IdentityRequest,
    @Param() path: ServerPairingPathDto,
  ): Promise<void> {
    await this.pairings.refuse(resourceContext(request), path.organizationId, path.pairingId);
  }
}

/**
 * The server's side (ADR 0043), called by the installer. No account: the reference of a live
 * command, then the secret the server drew, each sent in the body and never in the address.
 */
@ApiTags('fleet')
@Controller('server-pairings')
export class PairingRequestController {
  constructor(
    private readonly requests: PairingRequests,
    private readonly config: AppConfig,
  ) {}

  /** A server asks to join. The code is for its own terminal: an administrator types it. */
  @Post('present')
  @HttpCode(200)
  @AllowServerCredential()
  @IdentityAttemptLimit('pairing')
  @ApiOkResponse({ type: ServerPresentedDto })
  async presentServer(
    @Req() request: IdentityRequest,
    @Body() body: PresentServerDto,
  ): Promise<ServerPresentedDto> {
    const sourceAddress = publicPeerAddress(clientIp(request), () => true);
    const presented = await this.requests.present({
      reference: new Secret(body.reference),
      secretHash: body.secretHash,
      facts: Object.fromEntries(Object.entries(body.facts)),
      ...(sourceAddress ? { sourceAddress } : {}),
    });
    return { ...presented, gatewayAddress: gatewayAddress(this.config) };
  }

  /** What became of the request of the server that holds this secret. */
  @Post('answer')
  @HttpCode(200)
  @AllowServerCredential()
  @IdentityAttemptLimit('pairing')
  @ApiOkResponse({ type: PairingAnswerDto })
  readPairingAnswer(@Body() body: PairingSecretDto): Promise<PairingAnswerDto> {
    return this.requests.answer(new Secret(body.secret));
  }

  /** The installer of an accepted server says where it is, or that it stops there. */
  @Post('progress')
  @HttpCode(204)
  @AllowServerCredential()
  @IdentityAttemptLimit('pairing')
  @ApiNoContentResponse()
  reportPairingProgress(@Body() body: PairingProgressDto): Promise<void> {
    return this.requests.progress(new Secret(body.secret), body.step, body.stopped ?? false);
  }

  /** The accepted server gets the join token its agent enrolls with. */
  @Post('join-token')
  @HttpCode(200)
  @AllowServerCredential()
  @IdentityAttemptLimit('pairing')
  @ApiOkResponse({ type: PairingJoinTokenDto })
  async exchangePairingSecret(@Body() body: PairingSecretDto): Promise<PairingJoinTokenDto> {
    const { value, expiresAt } = await this.requests.joinToken(new Secret(body.secret));
    return { token: value.expose(), expiresAt: expiresAt.toISOString() };
  }
}
