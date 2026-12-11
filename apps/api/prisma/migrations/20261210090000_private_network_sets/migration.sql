-- The version of an organization's private network set (ADR 0034). It only grows, and follows the
-- clock, as the mesh's peer sets do (ADR 0033): a control plane restored from a backup continues
-- above any version a server already holds.
CREATE TABLE private_networks (
  organization_id uuid PRIMARY KEY,
  version bigint NOT NULL DEFAULT 0,
  -- SHA-256 of the sets sent at that version, without it: a run that would send the same sets
  -- sends none.
  sets_digest char(64),
  updated_at timestamptz(6) NOT NULL DEFAULT now(),
  CONSTRAINT private_networks_version_check CHECK (version >= 0),
  CONSTRAINT private_networks_sets_digest_check CHECK (sets_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT private_networks_organization_fkey FOREIGN KEY (organization_id)
    REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE RESTRICT
);

ALTER TABLE private_networks ENABLE ROW LEVEL SECURITY;
ALTER TABLE private_networks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON private_networks
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);
