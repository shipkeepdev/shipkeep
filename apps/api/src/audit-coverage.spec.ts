import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { ModulesContainer, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';

import { AppModule } from './app.module';
import { routeInventory } from './testing/route-inventory';

/**
 * PLAN M2.4c (CLAUDE.md rule 6): every state-changing route declares the audit events its
 * command publishes. A new mutating route fails here until its events are reviewed and listed.
 */
/**
 * POST routes that change nothing, so publish no event: they take a document in their body only to
 * answer about it, as a preview does (#214), or say which repository or which domain to look at
 * (ADR 0039). A server's reach opens connections and records nothing (#973).
 */
const READ_ONLY: readonly string[] = [
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/applications/:applicationId/repository-config/preview',
  'POST /organizations/:organizationId/repository-proposals',
  'POST /organizations/:organizationId/nodes/:nodeId/application-domain/check',
  'POST /organizations/:organizationId/nodes/:nodeId/reachability',
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/applications/:applicationId/reachability',
  // The secret travels in the body, never in the address (ADR 0043).
  'POST /server-pairings/answer',
];

const AUDITED: Readonly<Record<string, readonly string[]>> = {
  'POST /api-tokens': ['identity.api_token_created'],
  'POST /api-tokens/:id/revoke': ['identity.api_token_revoked'],
  'POST /auth/account/delete': ['identity.deletion_requested'],
  'POST /auth/account/export': ['identity.exported'],
  'POST /auth/account/keep': ['identity.deletion_cancelled', 'identity.logged_in'],
  'POST /auth/confirmations': ['confirmation.issued'],
  'POST /auth/legal/accept': ['identity.legal_accepted'],
  'POST /auth/login': ['identity.logged_in'],
  'POST /auth/logout': ['identity.logged_out'],
  'POST /auth/mfa/disable': ['identity.mfa_disabled'],
  'POST /auth/mfa/enable': ['identity.mfa_enabled'],
  'POST /auth/mfa/recovery': ['identity.mfa_recovery_regenerated'],
  'POST /auth/mfa/setup': ['identity.mfa_setup_requested'],
  'POST /auth/profile': ['identity.profile_updated'],
  'POST /auth/register': ['identity.registered', 'identity.legal_accepted'],
  'POST /auth/reset': ['identity.password_reset'],
  'POST /auth/reset/request': ['identity.reset_requested'],
  'POST /auth/sessions/:sessionId/revoke': ['identity.session_revoked'],
  'POST /auth/sessions/revoke-others': ['identity.sessions_revoked'],
  'POST /auth/verification/request': ['identity.verify_requested'],
  'POST /auth/verify': ['identity.email_verified'],
  'POST /organizations': ['organization.created', 'organization.dpa_accepted'],
  'POST /organizations/:organizationId/confirmations': ['confirmation.issued'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/confirmations':
    ['confirmation.issued'],
  'POST /organizations/:organizationId/delete': [
    'organization.deletion_requested',
    'deployment.cancelled',
  ],
  'POST /organizations/:organizationId/deletion/cancel': ['organization.deletion_cancelled'],
  'POST /organizations/:organizationId/export': ['organization.exported'],
  'POST /organizations/:organizationId/dpa/accept': ['organization.dpa_accepted'],
  'POST /organizations/:organizationId/join-tokens': ['fleet.join_token.issued'],
  'POST /organizations/:organizationId/server-pairings': ['fleet.server_pairing.opened'],
  'POST /organizations/:organizationId/server-pairings/:pairingId/code': [
    'fleet.server_pairing.code_refused',
    'fleet.server_pairing.ended',
  ],
  'POST /organizations/:organizationId/server-pairings/:pairingId/accept': [
    'fleet.server_pairing.confirmed',
    'fleet.server_pairing.code_refused',
    'fleet.server_pairing.ended',
  ],
  'POST /organizations/:organizationId/server-pairings/:pairingId/refuse': [
    'fleet.server_pairing.ended',
  ],
  'POST /server-pairings/present': ['fleet.server_pairing.presented'],
  'POST /server-pairings/progress': ['fleet.server_pairing.progressed'],
  'POST /server-pairings/join-token': ['fleet.join_token.issued'],
  'POST /organizations/:organizationId/members': ['membership.added'],
  'POST /organizations/:organizationId/members/:membershipId/remove': ['membership.removed'],
  'POST /organizations/:organizationId/members/:membershipId/role': ['membership.role_changed'],
  'POST /organizations/:organizationId/members/:membershipId/transfer-ownership': [
    'membership.role_changed',
  ],
  'POST /organizations/:organizationId/nodes/:nodeId/remove': ['fleet.node.removed'],
  'POST /organizations/:organizationId/nodes/:nodeId/untracked-containers/:name/remove': [
    'node.untracked_container_removal_requested',
  ],
  'POST /organizations/:organizationId/nodes/:nodeId/readopt': ['fleet.node.readopted'],
  'POST /organizations/:organizationId/agent-upgrades': ['fleet.agent_upgrade.started'],
  'POST /organizations/:organizationId/control-plane/upgrades': [
    'fleet.control_plane_upgrade.requested',
  ],
  'POST /organizations/:organizationId/nodes/:nodeId/application-domain': [
    'fleet.node.application_domain_changed',
  ],
  'POST /organizations/:organizationId/nodes/:nodeId/name': ['fleet.node.renamed'],
  'POST /organizations/:organizationId/nodes/:nodeId/public-addresses': [
    'fleet.node.public_addresses_changed',
  ],
  'POST /organizations/:organizationId/projects': ['project.created'],
  'POST /organizations/:organizationId/projects/:projectId/api-tokens/:id/revoke': [
    'identity.api_token_revoked',
  ],
  'POST /organizations/:organizationId/projects/:projectId/bindings': ['role_binding.assigned'],
  'POST /organizations/:organizationId/projects/:projectId/bindings/:membershipId/remove': [
    'role_binding.removed',
  ],
  'POST /organizations/:organizationId/projects/:projectId/environments': ['environment.created'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/databases': [
    'database.created',
  ],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/backups/:backupId/restore':
    ['database.created', 'database.backup_restore_requested'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/databases/:databaseId/backups/:backupId/restore':
    ['database.restore_requested'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/databases/:databaseId/start':
    ['database.start_requested', 'database.restore_requested'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/databases/:databaseId/stop':
    ['database.stop_requested'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/databases/:databaseId/restart':
    ['database.restart_requested'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/databases/:databaseId/backups':
    ['database.backup_requested'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/databases/:databaseId/backups/:backupId/cancel':
    ['database.backup_cancel_requested'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/databases/:databaseId/backup-schedule':
    ['database.backup_schedule_set'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/databases/:databaseId/backup-schedule/remove':
    ['database.backup_schedule_removed'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/backups/:backupId/remove':
    ['database.backup_deleted'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/databases/:databaseId/update':
    ['database.update_requested'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/databases/:databaseId/resize':
    ['database.resize_requested', 'database.resized'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/databases/:databaseId/rotate-password':
    ['database.rotate_requested'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/databases/:databaseId/delete':
    ['database.delete_requested', 'database.deleted'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/bindings': [
    'role_binding.assigned',
  ],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/bindings/:membershipId/remove':
    ['role_binding.removed'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/settings': [
    'environment.updated',
  ],
  'POST /organizations/:organizationId/projects/:projectId/settings': ['project.updated'],
  'POST /organizations/:organizationId/settings': ['organization.updated'],
  'POST /organizations/:organizationId/registries': ['registry.credentials_set'],
  'POST /organizations/:organizationId/backup-targets': ['backup_target.created'],
  'POST /organizations/:organizationId/backup-targets/:targetId/settings': [
    'backup_target.updated',
  ],
  'POST /organizations/:organizationId/backup-targets/:targetId/default': [
    'backup_target.default_changed',
  ],
  'POST /organizations/:organizationId/backup-targets/:targetId/remove': ['backup_target.removed'],
  'POST /organizations/:organizationId/server-providers': ['server_provider.connected'],
  'POST /organizations/:organizationId/server-providers/:providerId/remove': [
    'server_provider.removed',
  ],
  'POST /organizations/:organizationId/server-providers/:providerId/orders': [
    'server_order.confirmed',
    'server_order.created',
    'server_order.refused',
    'server_order.unknown',
  ],
  'POST /organizations/:organizationId/server-orders/:orderId/delete-server': [
    'server_order.deletion_confirmed',
    'server_order.server_deleted',
    'server_order.deletion_refused',
  ],
  'POST /organizations/:organizationId/github-app/manifests': ['github.app_flow_started'],
  'POST /organizations/:organizationId/github-app': ['github.app_created', 'github.app_replaced'],
  'POST /organizations/:organizationId/github-app/:appId/remove': ['github.app_removed'],
  'POST /organizations/:organizationId/github-app/installations': [
    'github.installation_added',
    'github.installation_suspended',
    'github.installation_unsuspended',
    'github.installation_repositories_changed',
  ],
  'POST /organizations/:organizationId/registries/:registryId/remove': [
    'registry.credentials_removed',
  ],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/secrets': [
    'secret.set',
  ],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/secrets/:name/remove':
    ['secret.removed'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/volumes/:volumeId/remove':
    ['volume.removal_requested', 'volume.removed'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/volumes/:volumeId/backups':
    ['volume.backup_requested'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/volumes/:volumeId/backups/:backupId/cancel':
    ['volume.backup_cancel_requested'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/applications/:applicationId/volumes/restore':
    [
      'application.restore_requested',
      'volume.backup_restore_requested',
      'release.created',
      'deployment.queued',
    ],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/volume-backups/:backupId/remove':
    ['volume.backup_deleted'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/clone': [
    'environment.created',
    'application.created',
  ],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/applications':
    ['application.created'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/applications/github':
    ['application.created'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/applications/:applicationId/repository-config/creation':
    [
      'application.config_written',
      'application.config_write_repeated',
      'application.config_write_failed',
      'application.config_write_unverified',
      'application.updated',
      'release.created',
      'deployment.queued',
    ],
  'POST /organizations/:organizationId/repository-applications': [
    'project.created',
    'environment.created',
    'secret.set',
    'application.created',
    'application.config_written',
    'application.config_write_repeated',
    'application.config_write_failed',
    'application.config_write_unverified',
    'release.created',
    'deployment.queued',
  ],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/applications/:applicationId/repository/connect':
    ['application.repository_connected'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/applications/:applicationId/config':
    ['application.updated'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/applications/:applicationId/repository-config/changes':
    [
      'application.config_written',
      'application.config_write_repeated',
      'application.config_write_failed',
      'application.config_write_unverified',
    ],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/applications/:applicationId/exec-sessions':
    ['exec.session.opened'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/applications/:applicationId/deployments':
    ['release.created', 'deployment.queued'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/applications/:applicationId/deployments/:deploymentId/rollback':
    ['release.created', 'deployment.queued'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/applications/:applicationId/deployments/:deploymentId/cancel':
    ['deployment.cancelled'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/applications/:applicationId/stop':
    ['deployment.queued'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/applications/:applicationId/maintenance/enter':
    ['deployment.queued'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/applications/:applicationId/maintenance/leave':
    ['deployment.queued'],
  'POST /organizations/:organizationId/projects/:projectId/environments/:environmentId/applications/:applicationId/delete':
    ['application.deleted', 'application.cleanup_requested'],
  'POST /webhooks/github/:organizationId': [
    'github.installation_added',
    'github.installation_removed',
    'github.installation_suspended',
    'github.installation_unsuspended',
    'github.installation_repositories_changed',
  ],
};

/** Production sources of the API, without tests and generated code. */
function sources(directory: string): string {
  return readdirSync(directory)
    .map((entry) => join(directory, entry))
    .map((path) => {
      if (statSync(path).isDirectory())
        return path.endsWith('generated') || path.endsWith('testing') ? '' : sources(path);
      return path.endsWith('.ts') && !path.endsWith('.spec.ts') ? readFileSync(path, 'utf8') : '';
    })
    .join('\n');
}

/**
 * An event name is emitted when the code spells it out, or builds it from its module prefix and
 * a literal last part (`identityEvent('registered')`, `` `membership.${action}` `` with
 * `'removed'`, `` `${purpose}_requested` ``).
 */
function emitted(code: string, event: string): boolean {
  const last = event.slice(event.lastIndexOf('.') + 1);
  const tail = last.slice(last.lastIndexOf('_') + 1);
  return [
    `'${event}'`,
    `'${last}'`,
    `\`${last}\``,
    `_${tail}\``,
    ...(last.includes('_') ? [`'${tail}'`] : []),
  ].some((form) => code.includes(form));
}

describe('audit coverage of state-changing routes', () => {
  let routes: { method: string; path: string }[];
  const code = sources(__dirname);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    routes = routeInventory(moduleRef.get(ModulesContainer), moduleRef.get(Reflector));
    await moduleRef.close();
  });

  it('declares the audit events of every mutating route, and nothing stale', () => {
    const posted = routes
      .filter((route) => route.method !== 'GET')
      .map((route) => `${route.method} ${route.path}`);
    // A read-only POST that no longer exists, or that is also declared audited, is stale.
    expect(READ_ONLY.filter((key) => !posted.includes(key) || key in AUDITED)).toEqual([]);
    const mutating = posted.filter((key) => !READ_ONLY.includes(key));
    expect(mutating.length).toBeGreaterThan(20);
    for (const key of mutating) expect(AUDITED[key], `${key}: list its audit events`).toBeDefined();
    expect(Object.keys(AUDITED).filter((key) => !mutating.includes(key))).toEqual([]);
  });

  it('names only events that the code publishes', () => {
    for (const [route, events] of Object.entries(AUDITED)) {
      expect(events.length, route).toBeGreaterThan(0);
      for (const event of events) expect(emitted(code, event), `${route}: ${event}`).toBe(true);
    }
  });
});
