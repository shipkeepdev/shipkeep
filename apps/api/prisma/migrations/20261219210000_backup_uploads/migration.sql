-- What a backup changes in its bucket (ADR 0038, section 6, #229), as durable external operations
-- (ADR 0036): its upload started, its upload completed, and whatever an attempt left removed.
ALTER TABLE external_operations DROP CONSTRAINT external_operations_kind_check;
ALTER TABLE external_operations ADD CONSTRAINT external_operations_kind_check
  CHECK (kind IN ('registry_tag_deletion', 'repository_config_change',
    'organization_registry_purge', 'organization_metrics_purge', 'organization_logs_purge',
    'backup_upload_start', 'backup_upload_completion', 'backup_removal'));
