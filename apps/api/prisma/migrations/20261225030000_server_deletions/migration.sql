-- The deletion, at its provider, of a server that was ordered (ADR 0044).
ALTER TABLE server_orders
  -- The IPv6 network that is the server's own: with its address, it tells one connected by hand.
  ADD COLUMN network varchar(49),
  ADD CONSTRAINT server_orders_network_check CHECK (network IS NULL OR state = 'created'),
  -- The server it became here, kept once that one is removed.
  ADD COLUMN node_id uuid UNIQUE REFERENCES nodes(id) ON DELETE SET NULL ON UPDATE RESTRICT,
  -- sending: confirmed, and the provider's answer is not known; done: it exists no more; refused: it
  -- is still there, or nobody can tell, and may be asked again.
  ADD COLUMN deletion varchar(16) CHECK (deletion IN ('sending', 'done', 'refused')),
  ADD COLUMN deletion_refusal varchar(64) CHECK (deletion_refusal ~ '^[a-z][a-z0-9_]*$'),
  ADD CONSTRAINT server_orders_deleted_check CHECK (deletion IS NULL OR state = 'created'),
  ADD CONSTRAINT server_orders_kept_check
    CHECK ((deletion IS NOT DISTINCT FROM 'refused') = (deletion_refusal IS NOT NULL));

-- A change outside PostgreSQL (ADR 0036).
ALTER TABLE external_operations DROP CONSTRAINT external_operations_kind_check;
ALTER TABLE external_operations ADD CONSTRAINT external_operations_kind_check
  CHECK (kind IN ('registry_tag_deletion', 'repository_config_change', 'repository_config_creation',
    'organization_registry_purge', 'organization_metrics_purge', 'organization_logs_purge',
    'backup_upload_start', 'backup_upload_completion', 'backup_removal', 'commit_status',
    'server_order', 'server_deletion'));
