-- The state of a deployment on its commit (ADR 0031, ADR 0036, #845), shown on GitHub as a durable
-- external operation.
ALTER TABLE external_operations DROP CONSTRAINT external_operations_kind_check;
ALTER TABLE external_operations ADD CONSTRAINT external_operations_kind_check
  CHECK (kind IN ('registry_tag_deletion', 'repository_config_change',
    'organization_registry_purge', 'organization_metrics_purge', 'organization_logs_purge',
    'backup_upload_start', 'backup_upload_completion', 'backup_removal', 'commit_status'));

-- The name a deployment's state goes by on its commit, written once when it is first shown: its
-- project or environment may be renamed before it ends, and GitHub would keep two statuses, one of
-- them pending for ever. Null for a deployment that shows none.
ALTER TABLE deployments ADD COLUMN status_context varchar(160)
  CHECK (status_context ~ '^shipkeep/[^/]+/[^/]+/[^/]+$');
