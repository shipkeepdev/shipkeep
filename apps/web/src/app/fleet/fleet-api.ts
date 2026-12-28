import { Injectable } from '@angular/core';

import type { MetricsRange } from '../delivery/delivery-api';
import { type Schema, WorkspaceApi } from '../workspace/workspace-api';

export type FleetNode = Schema<'NodeDto'>;
export type NodeMetrics = Schema<'NodeMetricsDto'>;
export type JoinToken = Schema<'JoinTokenIssuedDto'>;
export type OpenedPairing = Schema<'ServerPairingOpenedDto'>;
export type Pairing = Schema<'ServerPairingDto'>;
export type PairingServer = Schema<'PairingServerDto'>;
export type CodeResult = Schema<'PairingCodeResultDto'>;
export type NodeReplica = Schema<'NodeReplicaDto'>;
export type NodeReplicaList = Schema<'NodeReplicaListDto'>;
export type ServerVolume = Schema<'OrganizationVolumeDto'>;
export type ServerVolumeList = Schema<'OrganizationVolumeListDto'>;
export type AgentUpgradeOverview = Schema<'AgentUpgradeOverviewDto'>;
export type AgentUpgrade = Schema<'AgentUpgradeDto'>;
export type ControlPlane = Schema<'ControlPlaneDto'>;
export type ControlPlaneUpgrade = Schema<'ControlPlaneUpgradeDto'>;
export type DomainRecordCheck = Schema<'DomainRecordCheckDto'>;
export type SuggestedAddresses = Schema<'SuggestedAddressesDto'>;
export type NodeReachability = Schema<'NodeReachabilityDto'>;
export type UntrackedContainer = Schema<'UntrackedContainerDto'>;
export type NodeReadoption = Schema<'NodeReadoptionDto'>;

/**
 * Whether applications and databases can be placed on it. The machine of a control plane installed on
 * its own runs an agent too, and none of them (ADR 0028).
 */
export function runsApplications({ facts }: Pick<FleetNode, 'facts'>): boolean {
  return facts['role'] !== 'control-plane-only';
}

/** Whether the control plane runs on it, with applications beside it or alone (ADR 0028). */
export function runsControlPlane({ facts }: Pick<FleetNode, 'facts'>): boolean {
  return facts['role'] === 'control-plane' || facts['role'] === 'control-plane-only';
}

/**
 * Servers of an organization: listing, enrollment tokens, declared public addresses and confirmed
 * removal (SPEC 3.2, 3.6).
 */
@Injectable({ providedIn: 'root' })
export class FleetApi extends WorkspaceApi {
  async nodes(organizationId: string): Promise<readonly FleetNode[]> {
    return (
      await this.required(() =>
        this.client.GET('/api/v1/organizations/{organizationId}/nodes', {
          params: { path: { organizationId } },
        }),
      )
    ).items;
  }
  /** One server, removed ones included (#264). */
  node(organizationId: string, nodeId: string): Promise<FleetNode> {
    return this.required(() =>
      this.client.GET('/api/v1/organizations/{organizationId}/nodes/{nodeId}', {
        params: { path: { organizationId, nodeId } },
      }),
    );
  }
  /** The replicas placed on a server, at most 200, by application name (#264). */
  nodeReplicas(organizationId: string, nodeId: string): Promise<NodeReplicaList> {
    return this.required(() =>
      this.client.GET('/api/v1/organizations/{organizationId}/nodes/{nodeId}/replicas', {
        params: { path: { organizationId, nodeId } },
      }),
    );
  }
  /**
   * The volumes servers store, the fullest first and at most 200: those of one server, or those to
   * warn about in the organization (ADR 0038, section 9).
   */
  volumes(
    organizationId: string,
    query: { readonly nodeId?: string; readonly usage?: 'high' },
  ): Promise<ServerVolumeList> {
    return this.required(() =>
      this.client.GET('/api/v1/organizations/{organizationId}/volumes', {
        params: { path: { organizationId }, query },
      }),
    );
  }
  issueJoinToken(organizationId: string, body: Schema<'ReauthenticateMfaDto'>): Promise<JoinToken> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/join-tokens', {
        body,
        params: { path: { organizationId }, header: this.browser() },
      }),
    );
  }
  /** Opens a pairing for an hour: a server that runs its command presents itself (ADR 0043). */
  openPairing(organizationId: string): Promise<OpenedPairing> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/server-pairings', {
        params: { path: { organizationId }, header: this.browser() },
      }),
    );
  }
  pairing(organizationId: string, pairingId: string): Promise<Pairing> {
    return this.required(() =>
      this.client.GET('/api/v1/organizations/{organizationId}/server-pairings/{pairingId}', {
        params: { path: { organizationId, pairingId } },
      }),
    );
  }
  /** Which server the code of a terminal designates. A wrong code is an answer, not an error. */
  designateServer(organizationId: string, pairingId: string, code: string): Promise<CodeResult> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/server-pairings/{pairingId}/code', {
        body: { code },
        params: { path: { organizationId, pairingId }, header: this.browser() },
      }),
    );
  }
  acceptServer(
    organizationId: string,
    pairingId: string,
    body: Schema<'AcceptServerDto'>,
  ): Promise<CodeResult> {
    return this.required(() =>
      this.client.POST(
        '/api/v1/organizations/{organizationId}/server-pairings/{pairingId}/accept',
        { body, params: { path: { organizationId, pairingId }, header: this.browser() } },
      ),
    );
  }
  /** Ends a pairing and refuses its servers, one that was accepted and did not join included. */
  async refusePairing(organizationId: string, pairingId: string): Promise<void> {
    await this.execute(() =>
      this.client.POST(
        '/api/v1/organizations/{organizationId}/server-pairings/{pairingId}/refuse',
        { params: { path: { organizationId, pairingId }, header: this.browser() } },
      ),
    );
  }
  /** Containers the server runs that no placed replica matches, of known applications (#501). */
  async untrackedContainers(
    organizationId: string,
    nodeId: string,
  ): Promise<readonly UntrackedContainer[]> {
    return (
      await this.required(() =>
        this.client.GET(
          '/api/v1/organizations/{organizationId}/nodes/{nodeId}/untracked-containers',
          {
            params: { path: { organizationId, nodeId } },
          },
        ),
      )
    ).items;
  }
  /** Single-use token proving the user typed the container's exact name (SPEC 3.6, #501). */
  async confirmContainerRemoval(
    organizationId: string,
    nodeId: string,
    container: string,
    name: string,
  ): Promise<string> {
    return (
      await this.required(() =>
        this.client.POST('/api/v1/organizations/{organizationId}/confirmations', {
          body: { action: 'node.container.remove', target: `${nodeId}/${container}`, name },
          params: { path: { organizationId }, header: this.browser() },
        }),
      )
    ).token;
  }
  /** Asks the server to remove an untracked container, without its volumes (#501). */
  async removeUntrackedContainer(
    organizationId: string,
    nodeId: string,
    name: string,
    confirmation: string,
  ): Promise<void> {
    await this.required(() =>
      this.client.POST(
        '/api/v1/organizations/{organizationId}/nodes/{nodeId}/untracked-containers/{name}/remove',
        {
          body: { confirmation },
          params: { path: { organizationId, nodeId, name }, header: this.browser() },
        },
      ),
    );
  }
  /** Certificates the gateway refused for a server after a restore, waiting for an administrator (#487). */
  async readoptions(organizationId: string): Promise<readonly NodeReadoption[]> {
    return (
      await this.required(() =>
        this.client.GET('/api/v1/organizations/{organizationId}/node-readoptions', {
          params: { path: { organizationId } },
        }),
      )
    ).items;
  }
  /** Registers the server's waiting certificate the caller reviewed: password and second factor (#487, #545). */
  async readopt(
    organizationId: string,
    nodeId: string,
    body: Schema<'ReadoptNodeDto'>,
  ): Promise<void> {
    await this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/nodes/{nodeId}/readopt', {
        body,
        params: { path: { organizationId, nodeId }, header: this.browser() },
      }),
    );
  }
  /** Single-use token proving the user typed the server's exact name (SPEC 3.6). */
  async confirmRemoval(organizationId: string, node: FleetNode, name: string): Promise<string> {
    return (
      await this.required(() =>
        this.client.POST('/api/v1/organizations/{organizationId}/confirmations', {
          body: { action: 'node.remove', target: node.id, name },
          params: { path: { organizationId }, header: this.browser() },
        }),
      )
    ).token;
  }
  /** `volumes` names each volume the server stores, or it is refused (ADR 0038, section 8). */
  async removeNode(
    organizationId: string,
    nodeId: string,
    confirmation: string,
    volumes: readonly string[],
  ): Promise<void> {
    await this.execute(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/nodes/{nodeId}/remove', {
        body: { confirmation, volumes: [...volumes] },
        params: { path: { organizationId, nodeId }, header: this.browser() },
      }),
    );
  }
  /** Gives a server another name: nothing on it changes. */
  renameNode(organizationId: string, nodeId: string, name: string): Promise<FleetNode> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/nodes/{nodeId}/name', {
        body: { name },
        params: { path: { organizationId, nodeId }, header: this.browser() },
      }),
    );
  }
  /** Replaces the addresses the domain check compares DNS answers with (PLAN M3.6b1). */
  setPublicAddresses(
    organizationId: string,
    nodeId: string,
    publicAddresses: readonly string[],
  ): Promise<FleetNode> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/nodes/{nodeId}/public-addresses', {
        body: { publicAddresses: [...publicAddresses] },
        params: { path: { organizationId, nodeId }, header: this.browser() },
      }),
    );
  }
  /** Observed addresses to declare as its public ones: suggested, never saved (ADR 0039). */
  suggestedAddresses(organizationId: string, nodeId: string): Promise<SuggestedAddresses> {
    return this.required(() =>
      this.client.GET('/api/v1/organizations/{organizationId}/nodes/{nodeId}/suggested-addresses', {
        params: { path: { organizationId, nodeId } },
      }),
    );
  }
  /** Whether it answers from the internet on ports 80 and 443, asked by the control plane (#973). */
  checkReachability(organizationId: string, nodeId: string): Promise<NodeReachability> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/nodes/{nodeId}/reachability', {
        params: { path: { organizationId, nodeId } },
      }),
    );
  }
  /** The domain its applications get an address under, without the wildcard; null clears it. */
  setApplicationDomain(
    organizationId: string,
    nodeId: string,
    domain: string | null,
  ): Promise<FleetNode> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/nodes/{nodeId}/application-domain', {
        body: { domain },
        params: { path: { organizationId, nodeId } },
      }),
    );
  }
  /** Where a random name under a domain, saved or not, leads now. */
  checkApplicationDomain(
    organizationId: string,
    nodeId: string,
    domain: string,
  ): Promise<DomainRecordCheck> {
    return this.required(() =>
      this.client.POST(
        '/api/v1/organizations/{organizationId}/nodes/{nodeId}/application-domain/check',
        { body: { domain }, params: { path: { organizationId, nodeId } } },
      ),
    );
  }
  /** CPU, memory, disk and network of a server over the period (ADR 0024). */
  nodeMetrics(organizationId: string, nodeId: string, range: MetricsRange): Promise<NodeMetrics> {
    return this.required(() =>
      this.client.GET('/api/v1/organizations/{organizationId}/nodes/{nodeId}/metrics', {
        params: { path: { organizationId, nodeId }, query: { range } },
      }),
    );
  }
  /** The agents' target version, the servers on an older release and the newest rollout (ADR 0028). */
  agentUpgrades(organizationId: string): Promise<AgentUpgradeOverview> {
    return this.required(() =>
      this.client.GET('/api/v1/organizations/{organizationId}/agent-upgrades', {
        params: { path: { organizationId } },
      }),
    );
  }
  /** Upgrades every agent on an older release to `version`, the control plane's, one at a time. */
  startAgentUpgrade(organizationId: string, version: string): Promise<AgentUpgrade> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/agent-upgrades', {
        body: { version },
        params: { path: { organizationId }, header: this.browser() },
      }),
    );
  }
  /** The version of the control plane and, on its own server, what it can go to (ADR 0028). */
  controlPlane(organizationId: string): Promise<ControlPlane> {
    return this.required(() =>
      this.client.GET('/api/v1/organizations/{organizationId}/control-plane', {
        params: { path: { organizationId } },
      }),
    );
  }
  /** Single-use token proving the user typed the exact name of the control plane's server (SPEC 3.6). */
  async confirmControlPlaneUpgrade(
    organizationId: string,
    nodeId: string,
    name: string,
  ): Promise<string> {
    return (
      await this.required(() =>
        this.client.POST('/api/v1/organizations/{organizationId}/confirmations', {
          body: { action: 'control_plane.upgrade', target: nodeId, name },
          params: { path: { organizationId }, header: this.browser() },
        }),
      )
    ).token;
  }
  /** Upgrades the control plane to `version`, the release the person saw. */
  upgradeControlPlane(
    organizationId: string,
    version: string,
    confirmation: string,
  ): Promise<ControlPlaneUpgrade> {
    return this.required(() =>
      this.client.POST('/api/v1/organizations/{organizationId}/control-plane/upgrades', {
        body: { version, confirmation },
        params: { path: { organizationId }, header: this.browser() },
      }),
    );
  }
  /** Asks the control plane whether it is there, the only question it answers while it is upgraded. */
  async health(): Promise<void> {
    await this.required(() => this.client.GET('/api/v1/health'));
  }
  /** Values the browser request filter replaces; required by the generated types. */
  private browser(): { Origin: string; 'X-Shipkeep-CSRF': string } {
    return { Origin: this.origin, 'X-Shipkeep-CSRF': '' };
  }
}
