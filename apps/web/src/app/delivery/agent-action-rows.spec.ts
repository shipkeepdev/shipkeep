import { AMBER, BLUE, GREEN, GREY, RED } from '../dashboard/format';

import { actionName, agentActionRow, timestamp } from './agent-action-rows';
import type { AgentAction } from './delivery-api';
import { FR } from '../ui/fr';

const base: AgentAction = {
  id: '0190f5a8-7b1c-7e2d-8f3a-000000000101',
  kind: 'startContainer',
  nodeId: '0190f5a8-7b1c-7e2d-8f3a-000000000102',
  nodeName: 'srv-par-1',
  state: 'succeeded',
  step: 'started',
  attempts: 1,
  outcome: 'succeeded',
  reason: null,
  result: null,
  deploymentId: '0190f5a8-7b1c-7e2d-8f3a-000000000103',
  createdAt: '2026-11-11T10:12:58Z',
  updatedAt: '2026-11-11T10:13:01Z',
  completedAt: '2026-11-11T10:13:01Z',
};
const result = (fields: Partial<NonNullable<AgentAction['result']>>) => ({
  type: 'container' as const,
  containerId: null,
  imageDigest: null,
  healthy: null,
  exitCode: null,
  ...fields,
});

describe('agent action rows', () => {
  it('names actions as the closed list does', () => {
    expect(actionName('startContainer')).toBe('StartContainer');
    expect(actionName('upsertRoute')).toBe('UpsertRoute');
    expect(actionName('runReleaseTask')).toBe('RunReleaseTask');
  });

  it('writes the day and the time to the second', () => {
    const at = new Date(2026, 10, 11, 9, 5, 7).toISOString();
    expect(timestamp(at)).toBe('11/11 09:05:07');
  });

  it('shows a success as ok, with the server and the deployment', () => {
    expect(agentActionRow(base)).toEqual({
      id: base.id,
      at: base.createdAt,
      action: 'StartContainer',
      server: 'srv-par-1',
      result: { label: 'ok', color: GREEN },
      values: {},
      reason: null,
      deploymentId: base.deploymentId,
    });
  });

  it('shows a refusal with its reason, as the design does for an expired lease', () => {
    const row = agentActionRow({
      ...base,
      kind: 'stopContainer',
      state: 'failed',
      outcome: 'refused',
      reason: 'stale_lease_epoch',
    });
    expect(row.result).toEqual({ label: 'refused', color: AMBER });
    expect(row.reason).toBe('lease superseded');
  });

  it('gives every failure reason a fixed text, and none for a plain failure', () => {
    const failed = (reason: AgentAction['reason']) =>
      agentActionRow({ ...base, state: 'failed', outcome: 'failed', reason });
    expect(failed('deadline_exceeded')).toMatchObject({
      result: { label: 'failed', color: RED },
      reason: 'deadline exceeded',
    });
    expect(failed('unknown').reason).toBe('unknown error');
    expect(failed('action_failed').reason).toBeNull();
    for (const reason of [
      'malformed_request',
      'unsupported_action',
      'invalid_input',
      'idempotency_conflict',
    ] as const)
      expect(failed(reason).reason).toMatch(/^[a-z ]+$/);
  });

  it('says why an agent upgrade was refused, in French too (ADR 0028)', () => {
    const labels = {
      upgrade_dev_build: 'development build, not upgraded',
      upgrade_not_newer: 'already on this version or a later one',
      upgrade_unit_outdated: 'service predates upgrades',
      upgrade_unverified: 'release did not verify',
      upgrade_unavailable: 'release download failed',
      upgrade_in_progress: 'another upgrade not confirmed yet',
      control_plane_elsewhere: 'no control plane on this server',
      control_plane_by_hand: 'upgrade by hand once first',
      control_plane_invalid_bundle: 'incomplete release',
      control_plane_not_running: 'control plane not answering',
      control_plane_same_release: 'already on this version',
      control_plane_files_changed: 'files changed by hand',
      control_plane_pull_failed: 'images not downloaded',
      control_plane_older_release: 'older release',
      control_plane_no_room: 'no room to copy the database',
      control_plane_postgres_major: 'another major version of PostgreSQL',
      control_plane_other_files: 'other Compose files in use',
      control_plane_copy_failed: 'database not copied',
      control_plane_migration_failed: 'migration failed, put back',
      control_plane_check_failed: 'new version silent, put back',
      control_plane_start_failed: 'new version did not open',
      control_plane_interrupted: 'cut short, put back',
      control_plane_failed: 'not put back',
      control_plane_answer: 'unknown answer of the server',
    } as const;
    for (const [reason, label] of Object.entries(labels)) {
      const row = agentActionRow({
        ...base,
        kind: 'upgradeAgent',
        state: 'compensated',
        outcome: 'compensated',
        reason: reason as keyof typeof labels,
      });
      expect(row.action).toBe('UpgradeAgent');
      expect(row.reason).toBe(label);
      expect(FR[label], label).toBeTruthy();
    }
  });

  it('names the port that answers in place of the one checked, in French too (ADR 0039)', () => {
    for (const port of ['80', '3000', '4000', '4321', '5000', '8000', '8080', '8888'] as const) {
      const row = agentActionRow({
        ...base,
        kind: 'healthCheck',
        state: 'compensated',
        outcome: 'compensated',
        reason: `health_refused_${port}`,
      });
      const label = `nothing answers on its port, ${port} does`;
      expect(row.reason).toBe(label);
      expect(FR[label]).toBe(`rien ne répond sur son port, le ${port} répond`);
      // What the deployment says, word for word (pipeline.ts).
      expect(
        FR[
          `A replica did not become healthy: nothing answers on run.port, but its container answers on port ${port}. If that is the application, set run.port to ${port} in shipkeep.yml, then deploy again.`
        ],
      ).toContain(`mettez ${port} dans run.port`);
    }
  });

  it('says why a build failed, in French too (ADR 0030)', () => {
    const labels = {
      build_failed: 'build failed',
      build_timeout: 'build took too long',
      build_no_room: 'no room on the disk for the build',
      builder_unavailable: 'builder not answering',
    } as const;
    for (const [reason, label] of Object.entries(labels)) {
      const row = agentActionRow({
        ...base,
        kind: 'buildImage',
        state: 'compensated',
        outcome: 'compensated',
        reason: reason as keyof typeof labels,
      });
      expect(row.reason).toBe(label);
      expect(FR[label], label).toBeTruthy();
    }
  });

  it("says why a database's logins were not set, in French too (ADR 0038)", () => {
    const labels = {
      database_not_ready: 'database not answering',
      database_missing: 'database not found in its container',
      database_denied: "administrator's password refused",
    } as const;
    for (const [reason, label] of Object.entries(labels)) {
      const row = agentActionRow({
        ...base,
        kind: 'configureDatabase',
        state: 'compensated',
        outcome: 'compensated',
        reason: reason as keyof typeof labels,
      });
      expect(row.action).toBe('ConfigureDatabase');
      expect(row.reason).toBe(label);
      expect(FR[label], label).toBeTruthy();
    }
  });

  it('says why a backup failed, in French too (ADR 0038)', () => {
    const labels = {
      dump_failed: 'dump failed',
      dump_view_broken: 'a view of the database is broken',
      dump_collection_renamed: 'collection renamed during the backup',
      dump_outlived_changes: 'backup too long for the database',
      copy_interrupted: 'interrupted by a stop of the agent',
      storage_refused: 'storage refused the backup',
      storage_full: 'no space in the bucket',
      storage_unreachable: 'storage not answering',
      storage_untrusted: 'storage certificate not trusted',
      storage_address_refused: 'storage address not allowed',
      transfer_unsigned: 'control plane out of reach',
      transfer_refused: 'backup no longer expected',
      archive_too_large: 'backup too large',
      restore_failed: 'restore failed',
      out_of_memory: 'database out of memory',
      restore_denied: 'backup needs the administrator',
      restore_no_room: 'no room to restore the backup',
      database_not_empty: 'database not empty',
      archive_missing: 'archive not in the bucket',
      archive_replaced: 'not the archive of this backup',
      archive_damaged: 'archive cut short or changed',
      volume_changed: 'volume changed during the backup',
      volume_unsupported: 'volume holds a device',
      volume_not_empty: 'volume not empty',
      archive_unsafe: 'unsafe archive',
      pause_failed: 'container not paused',
      pause_too_long: 'pause too long',
      scratch_refused: 'not a scratch volume',
    } as const;
    for (const [reason, label] of Object.entries(labels)) {
      const row = agentActionRow({
        ...base,
        kind: 'dumpDatabase',
        state: 'compensated',
        outcome: 'compensated',
        reason: reason as keyof typeof labels,
      });
      expect(row.action).toBe('DumpDatabase');
      expect(row.reason).toBe(label);
      expect(FR[label], label).toBeTruthy();
    }
  });

  it('says that a backup or a restore held a stop back, in French too (ADR 0038)', () => {
    const { reason } = agentActionRow({
      ...base,
      kind: 'stopContainer',
      state: 'compensated',
      outcome: 'compensated',
      reason: 'copy_running',
    });
    expect(reason).toBe('backup or restore running');
    expect(FR[reason ?? '']).toBeTruthy();
  });

  it('says why a pull was undone, in French too, and why a deployment failed', () => {
    const undone = (reason: AgentAction['reason']) =>
      agentActionRow({
        ...base,
        kind: 'pullImage',
        state: 'compensated',
        outcome: 'compensated',
        reason,
      });
    const labels = {
      registry_denied: 'registry refused the pull',
      image_not_found: 'image not found',
      registry_unreachable: 'registry unreachable',
      registry_untrusted: 'registry certificate not trusted',
      registry_rate_limited: 'registry pull limit reached',
      registry_unavailable: 'registry error',
      disk_full: 'disk full',
      egress_unguarded: 'egress proxy missing',
    } as const;
    for (const [reason, label] of Object.entries(labels)) {
      expect(undone(reason as keyof typeof labels).reason).toBe(label);
      expect(FR[label], label).toBeTruthy();
    }
    // The sentences the API writes on a failed deployment (deployments/domain/pipeline.ts).
    for (const sentence of [
      'The server could not pull the image: the registry refused it. The image is private, the stored credentials are wrong, or it does not exist.',
      'The server could not pull the image: the registry does not have it.',
      'The server could not pull the image: it could not reach the registry.',
      "The server could not pull the image: it does not trust the registry's certificate.",
      'The server could not pull the image: the registry limits how many pulls it accepts, and this server reached the limit. Wait, then try again.',
      'The server could not pull the image: the registry answered with an error of its own. Try again in a few minutes.',
      'The server could not pull the image: its disk is full.',
    ])
      expect(FR[sentence], sentence).toMatch(/^Le serveur n'a pas pu récupérer l'image : /);
    expect(
      FR[
        "The server refused to pull the image: its Docker daemon does not go through Shipkeep's egress proxy, which keeps a registry from reaching the server's own network. Run the server installer again with --migrate yes to restore it."
      ],
    ).toMatch(/^Le serveur a refusé de récupérer l'image : /);
  });

  it('says when a container name is taken, in French too (issue #501)', () => {
    const row = agentActionRow({
      ...base,
      kind: 'createContainer',
      state: 'compensated',
      outcome: 'compensated',
      reason: 'container_name_taken',
    });
    expect(row.reason).toBe('container name already in use');
    expect(FR['container name already in use']).toBeTruthy();
    expect(
      FR[
        'The server did not create the container: another container already has its name. After a restore from an older backup, it is likely the container of a deployment that the backup does not know, and each such deployment makes one more attempt fail: deploy again until one succeeds. That container then shows as untracked on the page of its server, where it can be removed once you have checked that it is no longer needed.'
      ],
    ).toMatch(/^Le serveur n'a pas créé le conteneur : /);
  });

  it('says in French too that a volume and its data are gone', () => {
    const row = agentActionRow({
      ...base,
      kind: 'ensureVolume',
      state: 'compensated',
      outcome: 'compensated',
      reason: 'volume_missing',
    });
    expect(row.reason).toBe('volume no longer on the server');
    expect(FR['volume no longer on the server']).toBeTruthy();
    expect(
      FR[
        'The server no longer has a volume of this application that it made before: its disk was replaced, or the volume was removed there. Nothing was stopped and nothing was started, since the application would start without its data. Restore the disk of that server, or give the volume another name in the configuration to start with it empty.'
      ],
    ).toMatch(/^Le serveur n'a plus un volume de cette application/);
  });

  it('reports a probe or a release task that ran but did not pass', () => {
    const unhealthy = agentActionRow({
      ...base,
      kind: 'healthCheck',
      result: result({ type: 'health_check', healthy: false }),
    });
    expect(unhealthy.result).toEqual({ label: 'unhealthy', color: RED });
    const exited = agentActionRow({
      ...base,
      kind: 'runReleaseTask',
      result: result({ type: 'release_task', exitCode: 3 }),
    });
    expect(exited.result).toEqual({ label: 'exit code {code}', color: RED });
    expect(exited.values).toEqual({ code: 3 });
    const passed = agentActionRow({
      ...base,
      result: result({ type: 'release_task', exitCode: 0 }),
    });
    expect(passed.result.label).toBe('ok');
  });

  it('shows unfinished, expired, cancelled and undone actions', () => {
    const at = (state: AgentAction['state'], outcome: AgentAction['outcome']) =>
      agentActionRow({ ...base, state, outcome, completedAt: null }).result;
    expect(at('queued', 'in_progress')).toEqual({ label: 'queued', color: BLUE });
    expect(at('running', 'in_progress')).toEqual({ label: 'running', color: BLUE });
    expect(at('expired', 'expired')).toEqual({ label: 'expired', color: RED });
    expect(at('cancelled', 'cancelled')).toEqual({ label: 'cancelled', color: GREY });
    expect(at('compensated', 'compensated')).toEqual({ label: 'undone', color: GREY });
  });
});
