import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Secret } from '@shipkeep/domain';

import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { factorInput } from '../../identity/interface/mfa.dto';
import { RequireTenant } from '../../identity/interface/route-access';
import { SessionHeaders } from '../../identity/interface/session-headers';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { ConnectedProviders } from '../application/connected-providers';
import { ServerOrders } from '../application/server-orders';

import {
  ConnectServerProviderDto,
  OrderServerDto,
  ProviderOrganizationPathDto,
  serverChoice,
  ServerOffersDto,
  serverOffersDto,
  ServerOrderDto,
  serverOrderDto,
  ServerOrdersListDto,
  ServerProviderDto,
  serverProviderDto,
  ServerProviderPathDto,
  ServerProvidersListDto,
} from './server-provider.dto';

const PROVIDERS = ':organizationId/server-providers';

/**
 * The providers an organization orders servers from (ADR 0044). Sessions only: a key spends the
 * owner's money.
 */
@ApiTags('providers')
@ApiCookieAuth('session')
@Controller('organizations')
export class ServerProviderController {
  constructor(
    private readonly providers: ConnectedProviders,
    private readonly orders: ServerOrders,
  ) {}

  @Get(PROVIDERS)
  @RequireTenant('node.manage', 'organization')
  @IdentityAttemptLimit('api')
  @ApiOkResponse({ type: ServerProvidersListDto })
  async listServerProviders(
    @Req() request: IdentityRequest,
    @Param() path: ProviderOrganizationPathDto,
  ): Promise<ServerProvidersListDto> {
    const items = await this.providers.list(resourceContext(request), path.organizationId);
    return { items: items.map(serverProviderDto) };
  }

  /** Tries the key, then keeps it in the place of the one there was for this provider. */
  @Post(PROVIDERS)
  @HttpCode(201)
  @RequireTenant('integration.manage', 'organization')
  @IdentityAttemptLimit('token')
  @SessionHeaders()
  @ApiCreatedResponse({ type: ServerProviderDto })
  async connectServerProvider(
    @Req() request: IdentityRequest,
    @Param() path: ProviderOrganizationPathDto,
    @Body() body: ConnectServerProviderDto,
  ): Promise<ServerProviderDto> {
    return serverProviderDto(
      await this.providers.connect(
        resourceContext(request),
        path.organizationId,
        { provider: body.provider, key: new Secret(body.key) },
        new Secret(body.password),
        factorInput(body),
      ),
    );
  }

  /** What the provider sells now, and the public keys the owner has there. */
  @Get(`${PROVIDERS}/:providerId/offers`)
  @RequireTenant('billing.manage', 'organization')
  @IdentityAttemptLimit('api')
  @ApiOkResponse({ type: ServerOffersDto })
  async listServerOffers(
    @Req() request: IdentityRequest,
    @Param() path: ServerProviderPathDto,
  ): Promise<ServerOffersDto> {
    return serverOffersDto(
      await this.providers.offers(resourceContext(request), path.organizationId, path.providerId),
    );
  }

  /**
   * Orders a server, once. A refusal of the provider is not an error: the order says why no server
   * was created. When the answer was lost, the order stays `sending` until the server is found.
   */
  @Post(`${PROVIDERS}/:providerId/orders`)
  @HttpCode(201)
  @RequireTenant('billing.manage', 'organization')
  @IdentityAttemptLimit('token')
  @SessionHeaders()
  @ApiCreatedResponse({ type: ServerOrderDto })
  async orderServer(
    @Req() request: IdentityRequest,
    @Param() path: ServerProviderPathDto,
    @Body() body: OrderServerDto,
  ): Promise<ServerOrderDto> {
    return serverOrderDto(
      await this.orders.order(
        resourceContext(request),
        path.organizationId,
        path.providerId,
        serverChoice(body),
        new Secret(body.password),
        factorInput(body),
      ),
    );
  }

  /** The last orders of the organization, for the page that follows them. */
  @Get(':organizationId/server-orders')
  @RequireTenant('node.manage', 'organization')
  @IdentityAttemptLimit('api')
  @ApiOkResponse({ type: ServerOrdersListDto })
  async listServerOrders(
    @Req() request: IdentityRequest,
    @Param() path: ProviderOrganizationPathDto,
  ): Promise<ServerOrdersListDto> {
    const items = await this.orders.list(resourceContext(request), path.organizationId);
    return { items: items.map(serverOrderDto) };
  }

  /** Forgets the key. The servers ordered with it stay at the provider, and go on costing. */
  @Post(`${PROVIDERS}/:providerId/remove`)
  @HttpCode(204)
  @RequireTenant('integration.manage', 'organization')
  @IdentityAttemptLimit('api')
  @SessionHeaders()
  @ApiNoContentResponse()
  async removeServerProvider(
    @Req() request: IdentityRequest,
    @Param() path: ServerProviderPathDto,
  ): Promise<void> {
    await this.providers.remove(resourceContext(request), path.organizationId, path.providerId);
  }
}
