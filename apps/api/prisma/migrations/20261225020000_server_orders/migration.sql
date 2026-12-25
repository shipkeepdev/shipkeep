-- A server ordered at a provider with an organization's key (ADR 0044). The order is recorded before
-- it is sent, and is sent once: its identifier is the label that the server carries.
CREATE TABLE server_orders (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE RESTRICT,
  provider varchar(16) NOT NULL CHECK (provider IN ('hetzner')),
  -- The key it was sent with: null once it was removed, another version once it was replaced.
  provider_id uuid REFERENCES server_providers(id) ON DELETE SET NULL ON UPDATE RESTRICT,
  key_version integer NOT NULL CHECK (key_version >= 1),
  -- What the server presents itself to; its row lasts little more than its hour.
  pairing_id uuid UNIQUE REFERENCES server_pairings(id) ON DELETE SET NULL ON UPDATE RESTRICT,
  name varchar(40) NOT NULL,
  -- What was confirmed: the provider's names, the city that was read for the place, and what a month
  -- costs at most, in hundredths.
  type varchar(63) NOT NULL,
  place varchar(63) NOT NULL,
  city varchar(60) NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  monthly_net integer NOT NULL CHECK (monthly_net >= 0),
  monthly_gross integer NOT NULL CHECK (monthly_gross >= 0),
  -- sending: the provider's answer is not known; created; refused: nothing was bought; unknown: the
  -- answer was lost, and nobody can tell any more.
  state varchar(16) NOT NULL CHECK (state IN ('sending', 'created', 'refused', 'unknown')),
  refusal varchar(64) CHECK (refusal ~ '^[a-z][a-z0-9_]*$'),
  -- The server's identifier at the provider, and its public IPv4 address.
  server_id bigint CHECK (server_id > 0),
  address varchar(45),
  created_at timestamptz(6) NOT NULL,
  updated_at timestamptz(6) NOT NULL,
  CONSTRAINT server_orders_refused_check CHECK ((state = 'refused') = (refusal IS NOT NULL)),
  CONSTRAINT server_orders_created_check CHECK ((state = 'created') = (server_id IS NOT NULL)),
  CONSTRAINT server_orders_address_check CHECK (address IS NULL OR state = 'created')
);
CREATE INDEX server_orders_organization_id_created_at_idx
  ON server_orders (organization_id, created_at DESC);
-- One order at a time, until what became of it is known: two people, or two clicks, buy one server.
CREATE UNIQUE INDEX server_orders_sending_key ON server_orders (organization_id)
  WHERE state = 'sending';

ALTER TABLE server_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE server_orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON server_orders
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);
-- The purge function's policy (ADR 0037, section 8): the migration role alone, while it purges.
CREATE POLICY shipkeep_purge ON server_orders TO CURRENT_USER
  USING (pg_catalog.current_setting('shipkeep.purging', true) = 'on')
  WITH CHECK (pg_catalog.current_setting('shipkeep.purging', true) = 'on');

-- The order itself is a change outside PostgreSQL (ADR 0036).
ALTER TABLE external_operations DROP CONSTRAINT external_operations_kind_check;
ALTER TABLE external_operations ADD CONSTRAINT external_operations_kind_check
  CHECK (kind IN ('registry_tag_deletion', 'repository_config_change', 'repository_config_creation',
    'organization_registry_purge', 'organization_metrics_purge', 'organization_logs_purge',
    'backup_upload_start', 'backup_upload_completion', 'backup_removal', 'commit_status',
    'server_order'));
