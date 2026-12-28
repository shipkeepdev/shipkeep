import { actionReason, reasonText, summarizeAction } from './agent-action';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const CONTAINER = 'f'.repeat(64);

describe('summarizeAction', () => {
  it('reports unfinished actions as in progress, without a result', () => {
    for (const state of ['queued', 'pending', 'running', 'compensating'] as const)
      expect(summarizeAction({ state, error: null, result: { containerId: CONTAINER } })).toEqual({
        outcome: 'in_progress',
        reason: null,
        result: null,
      });
  });

  it('maps the agent refusals to stable reasons (SPEC 3.4)', () => {
    const refusals = {
      'malformed action request': 'malformed_request',
      'action not supported by this agent': 'unsupported_action',
      'stale lease epoch': 'stale_lease_epoch',
      'invalid action input': 'invalid_input',
      'idempotency key reused for a different action': 'idempotency_conflict',
    } as const;
    for (const [error, reason] of Object.entries(refusals))
      expect(summarizeAction({ state: 'failed', error, result: null })).toEqual({
        outcome: 'refused',
        reason,
        result: null,
      });
  });

  it('keeps execution failures apart from refusals', () => {
    expect(
      summarizeAction({ state: 'failed', error: 'action deadline exceeded', result: null }),
    ).toEqual({ outcome: 'failed', reason: 'deadline_exceeded', result: null });
    expect(summarizeAction({ state: 'failed', error: 'action failed', result: null })).toEqual({
      outcome: 'failed',
      reason: 'action_failed',
      result: null,
    });
    // The journal reports a failed operation without a message.
    expect(summarizeAction({ state: 'failed', error: null, result: null })).toEqual({
      outcome: 'failed',
      reason: 'action_failed',
      result: null,
    });
  });

  it('names why a step failed when the agent names it (SPEC 3.4)', () => {
    const causes = {
      'registry refused the pull': 'registry_denied',
      'image not found in the registry': 'image_not_found',
      'registry unreachable from the server': 'registry_unreachable',
      'registry certificate not trusted by the server': 'registry_untrusted',
      'registry pull limit reached': 'registry_rate_limited',
      'registry answered with a server error': 'registry_unavailable',
      'no space left on the server': 'disk_full',
      "the server's Docker does not go through its egress proxy": 'egress_unguarded',
      'a container with this name already exists on the server': 'container_name_taken',
      'a container on the server still uses the volume': 'volume_in_use',
      'the volume is not on the server any more': 'volume_missing',
      // HealthCheck: nothing answers on its port, or another usual one does (ADR 0039)
      'nothing answers on the port the health check reaches': 'health_refused',
      ...Object.fromEntries(
        (['80', '3000', '4000', '4321', '5000', '8000', '8080', '8888'] as const).map((port) => [
          `nothing answers on the port the health check reaches; port ${port} does`,
          `health_refused_${port}` as const,
        ]),
      ),
      // UpgradeAgent (ADR 0028)
      'a development build of the agent is not upgraded': 'upgrade_dev_build',
      'the agent already runs this version or a later one': 'upgrade_not_newer',
      "the agent's service predates upgrades: run the server installer with --migrate yes":
        'upgrade_unit_outdated',
      'the release archive did not verify': 'upgrade_unverified',
      'the release archive could not be downloaded': 'upgrade_unavailable',
      'another upgrade of the agent is not confirmed yet': 'upgrade_in_progress',
      // UpgradeControlPlane (ADR 0028)
      'this server does not run the control plane': 'control_plane_elsewhere',
      'this control plane was never upgraded with upgrade.sh: upgrade it by hand once':
        'control_plane_by_hand',
      "the release's bundle is not complete": 'control_plane_invalid_bundle',
      'the control plane was not running normally': 'control_plane_not_running',
      'the control plane already runs this version': 'control_plane_same_release',
      'files of the installation were changed by hand: upgrade it by hand, which says which':
        'control_plane_files_changed',
      'the images of the release could not be downloaded': 'control_plane_pull_failed',
      'the release is older than the one that runs': 'control_plane_older_release',
      'the disk has no room for a copy of the database': 'control_plane_no_room',
      'the release runs another major version of PostgreSQL, which needs its own procedure':
        'control_plane_postgres_major',
      'the installation was started with Compose files of its own: upgrade it by hand':
        'control_plane_other_files',
      'the database could not be copied; the previous version runs again':
        'control_plane_copy_failed',
      'the new version did not start, or its migrations failed; the previous version runs again':
        'control_plane_migration_failed',
      'the new version did not answer; the previous version runs again':
        'control_plane_check_failed',
      'the new version was checked, then did not open: see journalctl -u shipkeep-upgrade on the server':
        'control_plane_start_failed',
      'the upgrade was cut short; the previous version runs again': 'control_plane_interrupted',
      'the upgrade failed, and going back did not finish: see journalctl -u shipkeep-upgrade on the server':
        'control_plane_failed',
      'the upgrade service of the server gave an answer this agent does not know':
        'control_plane_answer',
      // BuildImage (ADR 0030)
      'the build failed: its output says why': 'build_failed',
      'the build did not finish in time': 'build_timeout',
      "the server's disk has no room for the build": 'build_no_room',
      "the server's builder does not answer": 'builder_unavailable',
      // ConfigureDatabase (ADR 0038)
      'the database does not accept connections': 'database_not_ready',
      'the database does not exist in its container': 'database_missing',
      "the database refuses its administrator's password": 'database_denied',
      // StopContainer, RemoveContainer and RemoveVolume during a copy (ADR 0038)
      'a backup or a restore of it is running': 'copy_running',
      // DumpDatabase (ADR 0038)
      "the database's dump failed": 'dump_failed',
      'a view of the database refers to something that no longer exists': 'dump_view_broken',
      'a collection of the database was renamed during the backup': 'dump_collection_renamed',
      'the backup lasted longer than the database keeps its changes': 'dump_outlived_changes',
      'the agent stopped during the backup or the restore': 'copy_interrupted',
      'the storage refused the backup': 'storage_refused',
      'no space in the bucket': 'storage_full',
      'the storage does not answer': 'storage_unreachable',
      "the storage's certificate is not trusted by the server": 'storage_untrusted',
      'the storage is not at an address this server may reach': 'storage_address_refused',
      "the control plane gave no address for the backup's parts": 'transfer_unsigned',
      "the control plane refused the backup's parts, or signed other ones": 'transfer_refused',
      'the backup does not fit in the parts of one upload': 'archive_too_large',
      "the database's restore failed": 'restore_failed',
      'the database ran out of memory': 'out_of_memory',
      "the backup holds what only the engine's administrator may create": 'restore_denied',
      'the server has no room to restore the backup': 'restore_no_room',
      'the database already holds something': 'database_not_empty',
      'the archive is not in the bucket': 'archive_missing',
      "the archive in the bucket is not this backup's": 'archive_replaced',
      'the archive is cut short, or was changed': 'archive_damaged',
      'the volume changed while it was backed up': 'volume_changed',
      'the volume holds something no backup keeps, such as a device': 'volume_unsupported',
      'the volume already holds something': 'volume_not_empty',
      'the backup holds something no volume may': 'archive_unsafe',
      'the container could not be paused': 'pause_failed',
      'the backup took longer than a container may stay paused': 'pause_too_long',
      'a scratch volume is for restore tests alone, and no other goes without a confirmation':
        'scratch_refused',
    } as const;
    for (const [error, reason] of Object.entries(causes)) {
      // A failed step is usually undone, so its action ends compensated.
      expect(summarizeAction({ state: 'compensated', error, result: null })).toEqual({
        outcome: 'compensated',
        reason,
        result: null,
      });
      expect(summarizeAction({ state: 'failed', error, result: null })).toEqual({
        outcome: 'failed',
        reason,
        result: null,
      });
      expect(actionReason(error)).toBe(reason);
      expect(reasonText(reason)).toBe(error);
    }
    // What agents of 0.1.0-alpha.4 to alpha.7 send for the same refusal is still read.
    expect(actionReason("the agent's service predates upgrades: run the installer again")).toBe(
      'upgrade_unit_outdated',
    );
  });

  it('gives a compensated action no reason when the agent named none', () => {
    for (const error of [null, 'action failed', 'password=hunter2', 'constructor'])
      expect(summarizeAction({ state: 'compensated', error, result: null })).toEqual({
        outcome: 'compensated',
        reason: null,
        result: null,
      });
  });

  it('reads a reason from an error text, and a text from a reason, without echoing anything', () => {
    expect(actionReason(null)).toBe('action_failed');
    expect(actionReason('invalid action input')).toBe('invalid_input');
    for (const error of ['pull failed: password=hunter2', 'constructor', '__proto__', ''])
      expect(actionReason(error)).toBe('unknown');
    expect(reasonText('invalid_input')).toBe('invalid action input');
    expect(reasonText('unknown')).toBeNull();
  });

  it('never echoes an unknown error text', () => {
    const leaked = 'pull failed: password=hunter2 for registry.example.com';
    const summary = summarizeAction({ state: 'failed', error: leaked, result: null });
    expect(summary).toEqual({ outcome: 'failed', reason: 'unknown', result: null });
    expect(JSON.stringify(summary)).not.toContain('hunter2');
    for (const error of ['constructor', '__proto__', 'toString', ''])
      expect(summarizeAction({ state: 'failed', error, result: null }).reason).toBe('unknown');
  });

  it('reports actions that expired on the control plane, were cancelled or compensated', () => {
    expect(summarizeAction({ state: 'expired', error: null, result: null }).outcome).toBe(
      'expired',
    );
    expect(summarizeAction({ state: 'cancelled', error: null, result: null }).outcome).toBe(
      'cancelled',
    );
    expect(summarizeAction({ state: 'compensated', error: null, result: null }).outcome).toBe(
      'compensated',
    );
  });

  it('summarizes typed results with their safe fields only', () => {
    const succeeded = (result: unknown) =>
      summarizeAction({ state: 'succeeded', error: null, result }).result;
    expect(succeeded({ containerId: CONTAINER })).toEqual({
      type: 'container',
      containerId: CONTAINER,
    });
    expect(succeeded({ imageDigest: DIGEST })).toEqual({ type: 'image', imageDigest: DIGEST });
    expect(succeeded({ buildImage: { imageDigest: DIGEST, sizeBytes: '10' } })).toEqual({
      type: 'image',
      imageDigest: DIGEST,
    });
    expect(
      succeeded({ healthCheck: { healthy: true, lastError: 'GET /health?token=secret' } }),
    ).toEqual({ type: 'health_check', healthy: true });
    // Protobuf JSON omits default values: an unhealthy result and exit code 0 are empty.
    expect(succeeded({ healthCheck: {} })).toEqual({ type: 'health_check', healthy: false });
    expect(succeeded({ releaseTask: { outputTail: 'DATABASE_URL=postgres://u:p@db' } })).toEqual({
      type: 'release_task',
      exitCode: 0,
    });
    expect(succeeded({ releaseTask: { exitCode: 3 } })).toEqual({
      type: 'release_task',
      exitCode: 3,
    });
    expect(succeeded({ transfer: { sha256: 'b'.repeat(64) } })).toEqual({ type: 'transfer' });
    expect(succeeded({ facts: { hostname: 'edge-1' } })).toEqual({ type: 'facts' });
    expect(succeeded(null)).toBeNull();
  });

  it('drops malformed or hostile result values', () => {
    const succeeded = (result: unknown) =>
      summarizeAction({ state: 'succeeded', error: null, result }).result;
    for (const bad of [
      { containerId: '../../etc/passwd' },
      { containerId: `${CONTAINER}<script>` },
      { containerId: 'f'.repeat(65) },
      { imageDigest: 'sha256:short' },
      { imageDigest: `registry.example.com/app@${DIGEST}` },
      { buildImage: { imageDigest: 42 } },
      { releaseTask: { exitCode: 1.5 } },
      { releaseTask: { exitCode: 2 ** 40 } },
      { healthCheck: { healthy: 'yes' } },
      { unknownResult: {} },
      'containerId',
      [CONTAINER],
    ])
      expect(succeeded(bad)).toBeNull();
  });
});
