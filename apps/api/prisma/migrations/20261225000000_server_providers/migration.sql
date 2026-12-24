-- The providers an organization orders servers from (ADR 0044): one key for each, which can spend its
-- owner's money. It is encrypted with the organization's data key, bound to its row, its provider and
-- its version, and no route returns it.
CREATE TABLE server_providers (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE RESTRICT,
  provider varchar(16) NOT NULL CHECK (provider IN ('hetzner')),
  -- The end of the key, to tell which one is stored.
  key_hint char(4) NOT NULL,
  key_enc bytea NOT NULL,
  -- Of the key, which is bound to it: another key is another version.
  version integer NOT NULL CHECK (version >= 1),
  -- When this key was tried, and could write.
  tried_at timestamptz(6) NOT NULL,
  created_at timestamptz(6) NOT NULL,
  updated_at timestamptz(6) NOT NULL,
  CONSTRAINT server_providers_organization_id_provider_key UNIQUE (organization_id, provider)
);

ALTER TABLE server_providers ENABLE ROW LEVEL SECURITY;
ALTER TABLE server_providers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON server_providers
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);
-- The purge function's policy (ADR 0037, section 8): the migration role alone, while it purges.
CREATE POLICY shipkeep_purge ON server_providers TO CURRENT_USER
  USING (pg_catalog.current_setting('shipkeep.purging', true) = 'on')
  WITH CHECK (pg_catalog.current_setting('shipkeep.purging', true) = 'on');
