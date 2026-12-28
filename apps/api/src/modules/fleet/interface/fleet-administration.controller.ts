import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiHeader,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Secret } from '@shipkeep/domain';

import { AllowApiToken } from '../../identity/interface/api-token-access';
import { IdentityAttemptLimit } from '../../identity/interface/identity-rate.guard';
import { factorInput, ReauthenticateMfaDto } from '../../identity/interface/mfa.dto';
import { RequireTenant } from '../../identity/interface/route-access';
import { DpaAcceptanceExempt } from '../../legal/interface/legal-access';
import { type IdentityRequest, resourceContext } from '../../identity/interface/session-http';
import { AppConfig } from '../../../platform/config/app-config';
import { AgentUpgrades } from '../application/agent-upgrades';
import { ControlPlaneUpgrades } from '../application/control-plane-upgrades';
import { FleetAdministration } from '../application/fleet-administration';
import { NodeDomains } from '../application/node-domains';

import {
  AgentUpgradeDto,
  CheckNodeApplicationDomainDto,
  DomainRecordCheckDto,
  SetNodeApplicationDomainDto,
  NodeReachabilityDto,
  SuggestedAddressesDto,
  agentUpgradeDto,
  AgentUpgradeOverviewDto,
  agentUpgradeOverviewDto,
  ControlPlaneDto,
  controlPlaneDto,
  ControlPlaneUpgradeDto,
  controlPlaneUpgradeDto,
  FleetOrganizationPathDto,
  JoinTokenIssuedDto,
  joinTokenIssuedDto,
  nodeDto,
  NodePageDto,
  NodePageQueryDto,
  NodeDto,
  NodePathDto,
  NodeReadoptedDto,
  NodeReadoptionPageDto,
  nodeReadoptionDto,
  ReadoptNodeDto,
  RemoveNodeDto,
  RenameNodeDto,
  SetNodePublicAddressesDto,
  StartAgentUpgradeDto,
  StartControlPlaneUpgradeDto,
} from './fleet-administration.dto';
import { gatewayAddress } from '../../../platform/config/gateway-address';

/**
 * Session-only fleet administration (PLAN M2.7a). Join tokens have no encrypted retry: a lost
 * response is answered by issuing a new token, never by replaying an enrollment secret.
 */
@ApiTags('fleet')
@ApiCookieAuth('session')
@Controller('organizations')
export class FleetAdministrationController {
  constructor(
    private readonly fleet: FleetAdministration,
    private readonly upgrades: AgentUpgrades,
    private readonly controlPlane: ControlPlaneUpgrades,
    private readonly domains: NodeDomains,
    private readonly config: AppConfig,
  ) {}

  /** The agents' target version, the servers still on an older release, and the newest rollout. */
  @Get(':organizationId/agent-upgrades')
  @RequireTenant('node.manage', 'organization')
  @IdentityAttemptLimit('api')
  @ApiOkResponse({ type: AgentUpgradeOverviewDto })
  async agentUpgrades(
    @Req() request: IdentityRequest,
    @Param() path: FleetOrganizationPathDto,
  ): Promise<AgentUpgradeOverviewDto> {
    return agentUpgradeOverviewDto(
      await this.upgrades.overview(resourceContext(request), path.organizationId),
    );
  }

  /** Upgrades every agent on an older release to the control plane's version, one at a time. */
  @Post(':organizationId/agent-upgrades')
  @HttpCode(202)
  @RequireTenant('node.manage', 'organization')
  @AllowApiToken('node.manage')
  @IdentityAttemptLimit('api')
  @ApiHeader({ name: 'Origin', required: false, description: 'Required for session requests.' })
  @ApiHeader({
    name: 'X-Shipkeep-CSRF',
    required: false,
    description: 'Required for session requests.',
  })
  @ApiAcceptedResponse({ type: AgentUpgradeDto })
  async startAgentUpgrade(
    @Req() request: IdentityRequest,
    @Param() path: FleetOrganizationPathDto,
    @Body() body: StartAgentUpgradeDto,
  ): Promise<AgentUpgradeDto> {
    return agentUpgradeDto(
      await this.upgrades.start(resourceContext(request), path.organizationId, body.version),
    );
  }

  /**
   * The version of the control plane and, for the organization that has its machine among its
   * servers alone, the release it can go to and the upgrade asked last (ADR 0028, section 3).
   */
  @Get(':organizationId/control-plane')
  @RequireTenant('node.manage', 'organization')
  @IdentityAttemptLimit('api')
  @ApiOkResponse({ type: ControlPlaneDto })
  async readControlPlane(
    @Req() request: IdentityRequest,
    @Param() path: FleetOrganizationPathDto,
  ): Promise<ControlPlaneDto> {
    return controlPlaneDto(
      await this.controlPlane.overview(resourceContext(request), path.organizationId),
    );
  }

  /**
   * Upgrades the control plane to the release offered: owners only, from a browser session, with a
   * confirmation token for its server. The interface closes while the machine works.
   */
  @Post(':organizationId/control-plane/upgrades')
  @HttpCode(202)
  @RequireTenant('control_plane.upgrade', 'organization')
  @IdentityAttemptLimit('api')
  @ApiHeader({ name: 'Origin', required: true })
  @ApiHeader({ name: 'X-Shipkeep-CSRF', required: true })
  @ApiAcceptedResponse({ type: ControlPlaneUpgradeDto })
  async upgradeControlPlane(
    @Req() request: IdentityRequest,
    @Param() path: FleetOrganizationPathDto,
    @Body() body: StartControlPlaneUpgradeDto,
  ): Promise<ControlPlaneUpgradeDto> {
    return controlPlaneUpgradeDto(
      await this.controlPlane.start(
        resourceContext(request),
        path.organizationId,
        body.version,
        new Secret(body.confirmation),
      ),
    );
  }

  @Post(':organizationId/join-tokens')
  @HttpCode(201)
  @RequireTenant('node.manage', 'organization')
  @IdentityAttemptLimit('token')
  @ApiHeader({ name: 'Origin', required: true })
  @ApiHeader({ name: 'X-Shipkeep-CSRF', required: true })
  @ApiCreatedResponse({ type: JoinTokenIssuedDto })
  async issueJoinToken(
    @Req() request: IdentityRequest,
    @Param() path: FleetOrganizationPathDto,
    @Body() body: ReauthenticateMfaDto,
  ): Promise<JoinTokenIssuedDto> {
    return joinTokenIssuedDto(
      await this.fleet.issueJoinToken(
        resourceContext(request),
        path.organizationId,
        new Secret(body.password),
        factorInput(body),
      ),
      gatewayAddress(this.config),
    );
  }

  /**
   * Registers the certificate the node presented after a restore rolled its registered one back
   * (#487, SPEC 3.1): the caller's password and second factor, like a join token, and the serial of
   * the certificate they reviewed (#545). Session only.
   */
  @Post(':organizationId/nodes/:nodeId/readopt')
  @HttpCode(200)
  @RequireTenant('node.manage', 'organization')
  @IdentityAttemptLimit('token')
  @ApiHeader({ name: 'Origin', required: true })
  @ApiHeader({ name: 'X-Shipkeep-CSRF', required: true })
  @ApiOkResponse({ type: NodeReadoptedDto })
  async readoptNode(
    @Req() request: IdentityRequest,
    @Param() path: NodePathDto,
    @Body() body: ReadoptNodeDto,
  ): Promise<NodeReadoptedDto> {
    const readopted = await this.fleet.readoptNode(
      resourceContext(request),
      path.organizationId,
      path.nodeId,
      body.certificateSerial,
      new Secret(body.password),
      factorInput(body),
    );
    return {
      certificateSerial: readopted.serial,
      certificateNotAfter: readopted.notAfter.toISOString(),
    };
  }

  /** The certificates waiting to be re-adopted, one per server at most (#487). */
  @Get(':organizationId/node-readoptions')
  @RequireTenant('node.manage', 'organization')
  @ApiOkResponse({ type: NodeReadoptionPageDto })
  async listReadoptions(
    @Req() request: IdentityRequest,
    @Param() path: FleetOrganizationPathDto,
  ): Promise<NodeReadoptionPageDto> {
    const pending = await this.fleet.listReadoptions(resourceContext(request), path.organizationId);
    return { items: pending.map(nodeReadoptionDto) };
  }

  /**
   * Destructive: requires a confirmation token for this node (SPEC 3.6, rule 7). Open while the
   * organization waits for its DPA: removing a server is how it leaves, never new work.
   */
  @Post(':organizationId/nodes/:nodeId/remove')
  @HttpCode(204)
  @RequireTenant('node.manage', 'organization')
  @DpaAcceptanceExempt()
  @AllowApiToken('node.manage')
  @IdentityAttemptLimit('api')
  @ApiHeader({ name: 'Origin', required: false, description: 'Required for session requests.' })
  @ApiHeader({
    name: 'X-Shipkeep-CSRF',
    required: false,
    description: 'Required for session requests.',
  })
  @ApiNoContentResponse()
  async removeNode(
    @Req() request: IdentityRequest,
    @Param() path: NodePathDto,
    @Body() body: RemoveNodeDto,
  ): Promise<void> {
    await this.fleet.removeNode(
      resourceContext(request),
      path.organizationId,
      path.nodeId,
      new Secret(body.confirmation),
      body.volumes,
    );
  }

  /** Gives the node another name. Nothing on the server changes. */
  @Post(':organizationId/nodes/:nodeId/name')
  @HttpCode(200)
  @RequireTenant('node.manage', 'organization')
  @AllowApiToken('node.manage')
  @IdentityAttemptLimit('api')
  @ApiHeader({ name: 'Origin', required: false, description: 'Required for session requests.' })
  @ApiHeader({
    name: 'X-Shipkeep-CSRF',
    required: false,
    description: 'Required for session requests.',
  })
  @ApiOkResponse({ type: NodeDto })
  async renameNode(
    @Req() request: IdentityRequest,
    @Param() path: NodePathDto,
    @Body() body: RenameNodeDto,
  ): Promise<NodeDto> {
    return nodeDto(
      await this.fleet.renameNode(
        resourceContext(request),
        path.organizationId,
        path.nodeId,
        body.name,
      ),
    );
  }

  /** Replaces the node's declared public addresses, compared by the domain check (M3.6b1). */
  @Post(':organizationId/nodes/:nodeId/public-addresses')
  @HttpCode(200)
  @RequireTenant('node.manage', 'organization')
  @AllowApiToken('node.manage')
  @IdentityAttemptLimit('api')
  @ApiHeader({ name: 'Origin', required: false, description: 'Required for session requests.' })
  @ApiHeader({
    name: 'X-Shipkeep-CSRF',
    required: false,
    description: 'Required for session requests.',
  })
  @ApiOkResponse({ type: NodeDto })
  async setNodePublicAddresses(
    @Req() request: IdentityRequest,
    @Param() path: NodePathDto,
    @Body() body: SetNodePublicAddressesDto,
  ): Promise<NodeDto> {
    return nodeDto(
      await this.fleet.setPublicAddresses(
        resourceContext(request),
        path.organizationId,
        path.nodeId,
        body.publicAddresses,
      ),
    );
  }

  /** Public addresses to suggest for the server; an administrator declares them (ADR 0039). */
  @Get(':organizationId/nodes/:nodeId/suggested-addresses')
  @RequireTenant('node.manage', 'organization')
  @IdentityAttemptLimit('api')
  @ApiOkResponse({ type: SuggestedAddressesDto })
  async suggestedAddresses(
    @Req() request: IdentityRequest,
    @Param() path: NodePathDto,
  ): Promise<SuggestedAddressesDto> {
    return this.domains.suggestAddresses(
      resourceContext(request),
      path.organizationId,
      path.nodeId,
    );
  }

  /** Sets or clears the domain the server's applications get an address under (ADR 0039). */
  @Post(':organizationId/nodes/:nodeId/application-domain')
  @HttpCode(200)
  @RequireTenant('node.manage', 'organization')
  @IdentityAttemptLimit('api')
  @ApiOkResponse({ type: NodeDto })
  async setNodeApplicationDomain(
    @Req() request: IdentityRequest,
    @Param() path: NodePathDto,
    @Body() body: SetNodeApplicationDomainDto,
  ): Promise<NodeDto> {
    return nodeDto(
      await this.domains.set(
        resourceContext(request),
        path.organizationId,
        path.nodeId,
        body.domain,
      ),
    );
  }

  /** Looks up a random name under a domain, before it is saved or after. Nothing is written. */
  @Post(':organizationId/nodes/:nodeId/application-domain/check')
  @HttpCode(200)
  @RequireTenant('node.manage', 'organization')
  @IdentityAttemptLimit('api')
  @ApiOkResponse({ type: DomainRecordCheckDto })
  async checkNodeApplicationDomain(
    @Req() request: IdentityRequest,
    @Param() path: NodePathDto,
    @Body() body: CheckNodeApplicationDomainDto,
  ): Promise<DomainRecordCheckDto> {
    return this.domains.check(
      resourceContext(request),
      path.organizationId,
      path.nodeId,
      body.domain,
    );
  }

  /** Whether the server answers on ports 80 and 443 from the control plane. Nothing is written. */
  @Post(':organizationId/nodes/:nodeId/reachability')
  @HttpCode(200)
  @RequireTenant('node.manage', 'organization')
  @IdentityAttemptLimit('reach')
  @ApiOkResponse({ type: NodeReachabilityDto })
  async checkNodeReachability(
    @Req() request: IdentityRequest,
    @Param() path: NodePathDto,
  ): Promise<NodeReachabilityDto> {
    return this.domains.reach(resourceContext(request), path.organizationId, path.nodeId);
  }

  @Get(':organizationId/nodes/:nodeId')
  @RequireTenant('node.manage', 'organization')
  @IdentityAttemptLimit('api')
  @ApiOkResponse({ type: NodeDto })
  async getNode(@Req() request: IdentityRequest, @Param() path: NodePathDto): Promise<NodeDto> {
    return nodeDto(
      await this.fleet.getNode(resourceContext(request), path.organizationId, path.nodeId),
    );
  }

  @Get(':organizationId/nodes')
  @RequireTenant('node.manage', 'organization')
  @AllowApiToken('node.manage')
  @IdentityAttemptLimit('api')
  @ApiOkResponse({ type: NodePageDto })
  async listNodes(
    @Req() request: IdentityRequest,
    @Param() path: FleetOrganizationPathDto,
    @Query() query: NodePageQueryDto,
  ): Promise<NodePageDto> {
    const nodes = await this.fleet.listNodes(
      resourceContext(request),
      path.organizationId,
      query.cursor,
    );
    const now = new Date();
    const items = nodes.slice(0, query.limit).map((node) => nodeDto(node, now));
    return { items, nextCursor: items.length === query.limit ? (items.at(-1)?.id ?? null) : null };
  }
}
