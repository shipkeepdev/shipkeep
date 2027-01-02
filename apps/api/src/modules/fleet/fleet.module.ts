import { Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { API_VERSION } from '../../platform/health/health.controller';
import { JobsModule } from '../../platform/jobs/jobs.module';
import { PrismaUnitOfWork } from '../../platform/prisma/prisma-unit-of-work';
import { IdentityModule } from '../identity/identity.module';
import { TenantAccessModule } from '../organizations/tenant-access.module';

import { ConfirmationsModule } from '../confirmations/confirmations.module';

import { AuditModule } from '../audit/audit.module';

import { ExecSessionRegistry } from './application/exec-relay';
import { ExecSessionChecks } from './infrastructure/exec-session-checks';
import { PrismaExecSessionClosingLock } from './infrastructure/prisma-exec-session-closing-lock';
import { FleetAdministration } from './application/fleet-administration';
import { NodeConnections } from './application/node-connections';
import { NodeDomains } from './application/node-domains';
import { NodeNames } from './application/node-names';
import { WEB_PORT_PROBE, WebReach } from './application/web-reach';
import { NodeConfirmationTarget } from './application/node-confirmation-target';
import { FleetAdministrationController } from './interface/fleet-administration.controller';
import {
  PairingRequestController,
  ServerPairingController,
} from './interface/server-pairing.controller';
import { OrderedServers } from './application/ordered-servers';
import { PairingLifecycle } from './application/pairing-lifecycle';
import { PairingRequests } from './application/pairing-requests';
import { ServerPairings } from './application/server-pairings';
import { BuiltInstaller } from './infrastructure/built-installer';
import { PrismaServerPairingStore } from './infrastructure/prisma-server-pairing.store';
import { InstallationKeysModule } from './installation-keys.module';
import { AuthenticateNode } from './application/authenticate-node';
import { NodeReadoptions } from './application/readopt-node';
import { RenewNodeCertificate } from './application/renew-node-certificate';
import { PrismaNodeCredentialStore } from './infrastructure/prisma-node-credential.store';
import { PrismaNodeReadoptionStore } from './infrastructure/prisma-node-readoption.store';
import { AppConfig } from '../../platform/config/app-config';
import { controlPlaneHostProvider } from '../../platform/config/control-plane-host';
import { DnsDomainResolver, DOMAIN_RESOLVER } from '../../platform/net/domain-resolver';
import { AgentGateway } from './interface/agent-gateway';
import { EnrollmentAdmission } from './interface/enrollment-admission';
import { LogStreams } from './interface/log-stream';
import { NodeStream } from './interface/node-stream';
import { TcpWebPortProbe } from './infrastructure/tcp-web-port-probe';

import { EnrollNode } from './application/enroll-node';
import { IssueJoinToken } from './application/issue-join-token';
import {
  AGENT_UPGRADE_WAKER,
  AgentUpgrades,
  CONTROL_PLANE_VERSION,
} from './application/agent-upgrades';
import {
  AGENT_ACTION_STORE,
  AGENT_RELEASES,
  AGENT_UPGRADE_STORE,
  CONTAINER_POOL,
  CONTROL_PLANE_RELEASES,
  INSTALLER_SOURCE,
  JOIN_TOKEN_STORE,
  SERVER_PAIRING_STORE,
  NODE_IMAGE_STORE,
  NODE_STORE,
  WIREGUARD_POOL,
  WIREGUARD_RANGES,
  WIREGUARD_STORE,
  MESH_STORE,
  NODE_CREDENTIAL_STORE,
  NODE_READOPTION_STORE,
  FLEET_TRANSACTION,
  EXEC_SESSION_CHECKS,
  EXEC_SESSION_CLOSING_LOCK,
} from './application/ports';
import {
  PrismaJoinTokenStore,
  PrismaNodeStore,
  PrismaWireGuardStore,
  PrismaMeshStore,
} from './infrastructure/prisma-fleet.stores';
import { WireGuardAddresses } from './application/wireguard-addresses';
import { WireGuardMembership } from './application/wireguard-membership';
import { MeshPeers } from './application/mesh-peers';
import { NodeDisk } from './application/node-disk';
import { NodeHellos } from './application/node-hellos';
import { NodeImages } from './application/node-images';
import { TransferSigning } from './application/transfer-signing';
import { PrivateNetworkReports } from './application/private-network-reports';
import { MeshPeersQueue } from './infrastructure/mesh-peers-queue';
import {
  containerPoolSetting,
  DEFAULT_CONTAINER_POOL,
  parseWireGuardPool,
} from './domain/wireguard';
import type { ParsedConfig } from '../../platform/config/config.schema';
import { ActionSecretsWorker } from './infrastructure/action-secrets-worker';
import { AgentUpgradeQueue } from './infrastructure/agent-upgrade-queue';
import { AgentUpgradeWorker } from './infrastructure/agent-upgrade-worker';
import { ControlPlaneUpgrades } from './application/control-plane-upgrades';
import { GithubAgentReleases } from './infrastructure/github-agent-releases';
import { GithubControlPlaneReleases } from './infrastructure/github-control-plane-releases';
import { PrismaAgentActionStore } from './infrastructure/prisma-agent-action.store';
import { PrismaNodeImageStore } from './infrastructure/prisma-node-image.store';
import { PrismaAgentUpgradeStore } from './infrastructure/prisma-agent-upgrade.store';
import { AgentActions } from './application/agent-actions';
import { NodeLiveness } from './application/node-liveness';
import { LogBatches } from './application/log-batches';
import { MetricsReports } from './application/metrics-reports';
import { StateReports } from './application/state-reports';
import { QuotasModule } from '../quotas/quotas.module';
import { LegalModule } from '../legal/legal.module';

/**
 * Fleet: nodes, enrollment, certificates (SPEC section 3.2). Agents use the gRPC gateway;
 * organization administrators use the session-only REST routes of M2.7.
 */
@Module({
  imports: [
    IdentityModule,
    TenantAccessModule,
    InstallationKeysModule,
    ConfirmationsModule,
    JobsModule,
    AuditModule,
    QuotasModule,
    LegalModule,
  ],
  controllers: [FleetAdministrationController, ServerPairingController, PairingRequestController],
  providers: [
    FleetAdministration,
    ServerPairings,
    PairingRequests,
    PairingLifecycle,
    OrderedServers,
    { provide: SERVER_PAIRING_STORE, useClass: PrismaServerPairingStore },
    { provide: INSTALLER_SOURCE, useClass: BuiltInstaller },
    NodeConnections,
    NodeDomains,
    NodeNames,
    WebReach,
    { provide: WEB_PORT_PROBE, useClass: TcpWebPortProbe },
    { provide: DOMAIN_RESOLVER, useClass: DnsDomainResolver },
    controlPlaneHostProvider,
    NodeConfirmationTarget,
    AgentGateway,
    {
      provide: EnrollmentAdmission,
      useFactory: (config: AppConfig) => EnrollmentAdmission.fromConfig(config),
      inject: [AppConfig],
    },
    NodeStream,
    LogStreams,
    ExecSessionRegistry,
    ExecSessionChecks,
    { provide: EXEC_SESSION_CHECKS, useExisting: ExecSessionChecks },
    { provide: EXEC_SESSION_CLOSING_LOCK, useClass: PrismaExecSessionClosingLock },
    AuthenticateNode,
    RenewNodeCertificate,
    { provide: FLEET_TRANSACTION, useExisting: PrismaUnitOfWork },
    { provide: NODE_CREDENTIAL_STORE, useClass: PrismaNodeCredentialStore },
    { provide: NODE_READOPTION_STORE, useClass: PrismaNodeReadoptionStore },
    NodeReadoptions,
    { provide: JOIN_TOKEN_STORE, useClass: PrismaJoinTokenStore },
    { provide: NODE_STORE, useClass: PrismaNodeStore },
    { provide: WIREGUARD_STORE, useClass: PrismaWireGuardStore },
    { provide: MESH_STORE, useClass: PrismaMeshStore },
    {
      provide: WIREGUARD_POOL,
      inject: [ConfigService],
      // Refused at startup: a pool that is not private and aligned would hand out wrong addresses.
      useFactory: (config: ConfigService<ParsedConfig, true>) => {
        const pool = parseWireGuardPool(config.get('SHIPKEEP_WIREGUARD_POOL', { infer: true }));
        if (!pool)
          throw new Error(
            'SHIPKEEP_WIREGUARD_POOL must be a private, aligned IPv4 CIDR of /8 to /24, such as 10.210.0.0/16.',
          );
        return pool;
      },
    },
    {
      // How ranges relate (ADR 0037): the configuration schema admits `unique` or `per-organization`.
      provide: WIREGUARD_RANGES,
      inject: [AppConfig],
      useFactory: (config: AppConfig) => config.get('SHIPKEEP_WIREGUARD_RANGES'),
    },
    {
      provide: CONTAINER_POOL,
      inject: [AppConfig],
      // A value set that the agent would refuse is refused at startup, as the WireGuard pool. `off`,
      // or unset with a default that overlaps the WireGuard pool: the private network stays off.
      // Through AppConfig, which reads an empty variable as unset.
      useFactory: (config: AppConfig) => {
        const wireGuard = parseWireGuardPool(config.get('SHIPKEEP_WIREGUARD_POOL'));
        // The WIREGUARD_POOL provider refuses that pool at startup with its own message.
        if (!wireGuard) throw new Error('SHIPKEEP_WIREGUARD_POOL is invalid.');
        const setting = containerPoolSetting(config.get('SHIPKEEP_CONTAINER_POOL'), wireGuard);
        const logger = new Logger('Fleet');
        if (setting.kind === 'pool') return setting.pool;
        if (setting.chosen) {
          logger.log('SHIPKEEP_CONTAINER_POOL is off: the private network between servers is off.');
          return '';
        }
        if (setting.kind === 'invalid')
          throw new Error(
            `SHIPKEEP_CONTAINER_POOL must be a private, aligned IPv4 /13 apart from SHIPKEEP_WIREGUARD_POOL (${wireGuard.cidr}), such as ${setting.suggestion}, or off.`,
          );
        logger.error(
          `SHIPKEEP_CONTAINER_POOL is unset, and its default, ${DEFAULT_CONTAINER_POOL}, overlaps SHIPKEEP_WIREGUARD_POOL (${wireGuard.cidr}): the private network between servers stays off. Set SHIPKEEP_CONTAINER_POOL to a private, aligned IPv4 /13 apart from it, such as ${setting.suggestion}, before enrolling servers that use it, or to off.`,
        );
        return '';
      },
    },
    WireGuardAddresses,
    WireGuardMembership,
    MeshPeers,
    MeshPeersQueue,
    NodeHellos,
    NodeDisk,
    TransferSigning,
    PrivateNetworkReports,
    { provide: AGENT_ACTION_STORE, useClass: PrismaAgentActionStore },
    { provide: NODE_IMAGE_STORE, useClass: PrismaNodeImageStore },
    AgentActions,
    ActionSecretsWorker,
    NodeImages,
    { provide: AGENT_UPGRADE_STORE, useClass: PrismaAgentUpgradeStore },
    { provide: AGENT_RELEASES, useFactory: () => new GithubAgentReleases() },
    { provide: CONTROL_PLANE_VERSION, useValue: API_VERSION },
    AgentUpgradeQueue,
    { provide: AGENT_UPGRADE_WAKER, useExisting: AgentUpgradeQueue },
    AgentUpgrades,
    AgentUpgradeWorker,
    { provide: CONTROL_PLANE_RELEASES, useFactory: () => new GithubControlPlaneReleases() },
    ControlPlaneUpgrades,
    NodeLiveness,
    StateReports,
    MetricsReports,
    LogBatches,
    IssueJoinToken,
    EnrollNode,
  ],
  exports: [
    AgentGateway,
    // The operator's deletion of an organization removes its servers (ADR 0037, section 8).
    FleetAdministration,
    EnrollmentAdmission,
    IssueJoinToken,
    EnrollNode,
    InstallationKeysModule,
    AuthenticateNode,
    RenewNodeCertificate,
    AgentActions,
    ActionSecretsWorker,
    // Whether the servers of an application answer from the internet (#973).
    WebReach,
    // The pairing of a server ordered at a provider (ADR 0044).
    OrderedServers,
    // What each server holds of old images, for the module that knows who needs which (#217).
    NodeImages,
    AgentUpgradeWorker,
    MeshPeersQueue,
    NodeHellos,
    TransferSigning,
    CONTAINER_POOL,
    StateReports,
    MetricsReports,
    LogBatches,
    ExecSessionRegistry,
    ExecSessionChecks,
    EXEC_SESSION_CHECKS,
  ],
})
export class FleetModule {}
