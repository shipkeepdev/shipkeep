-- A purge begins by a claim (#864). A cancellation and a purge that both read the deletion as theirs could
-- cross: the cancellation succeeded, and the purge went on to delete the organization's images, metrics
-- and logs. The claim is written under the organization's row lock, which a cancellation takes too:
-- whichever comes first decides, and the other one sees it.
ALTER TABLE organizations ADD COLUMN purge_started_at timestamptz(6);
ALTER TABLE organizations ADD CONSTRAINT organizations_purge_started
  CHECK (purge_started_at IS NULL OR purge_at IS NOT NULL);

-- A purge an earlier release began keeps going, and stays past cancelling.
SELECT pg_catalog.set_config('shipkeep.purging', 'on', true);
UPDATE organizations o SET purge_started_at = pg_catalog.now()
  WHERE o.purge_at IS NOT NULL AND o.purge_at <= pg_catalog.now()
    AND EXISTS (SELECT 1 FROM external_operations e
      WHERE e.organization_id = o.id AND e.created_at >= o.deletion_requested_at
        AND e.kind IN ('organization_registry_purge', 'organization_metrics_purge',
          'organization_logs_purge'));
SELECT pg_catalog.set_config('shipkeep.purging', 'off', true);
