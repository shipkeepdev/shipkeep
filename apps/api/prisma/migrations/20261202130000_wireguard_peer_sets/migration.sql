-- The version of an organization's WireGuard peer set (ADR 0033). It only grows: each change of
-- the mesh's members takes the next one, and a server that reports a higher one, after a restore
-- from a snapshot, makes it continue above. A tenant table: an organization sees its own only.
CREATE TABLE wireguard_meshes (
  organization_id uuid PRIMARY KEY,
  version bigint NOT NULL DEFAULT 0,
  updated_at timestamptz(6) NOT NULL DEFAULT now(),
  CONSTRAINT wireguard_meshes_version_check CHECK (version >= 0),
  CONSTRAINT wireguard_meshes_organization_fkey FOREIGN KEY (organization_id)
    REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE RESTRICT
);

ALTER TABLE wireguard_meshes ENABLE ROW LEVEL SECURITY;
ALTER TABLE wireguard_meshes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON wireguard_meshes
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);

-- The version of the peer set a node says it applied, from its Hello and its state reports.
ALTER TABLE nodes ADD COLUMN peer_list_version bigint NOT NULL DEFAULT 0;
ALTER TABLE nodes ADD CONSTRAINT nodes_peer_list_version_check CHECK (peer_list_version >= 0);
