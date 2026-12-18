-- Legal documents accepted (ADR 0037, section 9, #711): the terms by an account for itself, the
-- data processing agreement (DPA) by an owner for an organization. The privacy policy is
-- information, never accepted, so it has no row. A row is never changed: the runtime role reads
-- and inserts only (deploy/postgres/runtime-role.sql), and no UPDATE or DELETE policy exists. The
-- rows of an account or an organization go with it.
CREATE TABLE legal_acceptances (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  organization_id uuid,
  document varchar(16) NOT NULL,
  version varchar(64) NOT NULL,
  accepted_at timestamptz(6) NOT NULL,
  -- The terms bind an account, the DPA an organization.
  CONSTRAINT legal_acceptances_document_check CHECK (
    (document = 'terms' AND organization_id IS NULL)
    OR (document = 'dpa' AND organization_id IS NOT NULL)
  ),
  CONSTRAINT legal_acceptances_version_check
    CHECK (version ~ '^[A-Za-z0-9]([A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$'),
  CONSTRAINT legal_acceptances_user_fkey FOREIGN KEY (user_id)
    REFERENCES users(id) ON DELETE CASCADE ON UPDATE RESTRICT,
  CONSTRAINT legal_acceptances_organization_fkey FOREIGN KEY (organization_id)
    REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE RESTRICT
);
CREATE INDEX legal_acceptances_user_id_idx ON legal_acceptances (user_id);
CREATE INDEX legal_acceptances_organization_id_idx ON legal_acceptances (organization_id);
-- Once per version: an account accepts the terms once, an organization the DPA once, whichever of
-- its owners accepts first. A second acceptance records nothing.
CREATE UNIQUE INDEX legal_acceptances_terms_key ON legal_acceptances (user_id, version)
  WHERE document = 'terms';
CREATE UNIQUE INDEX legal_acceptances_dpa_key ON legal_acceptances (organization_id, version)
  WHERE document = 'dpa';

-- An account's rows are read outside any organization, and written there only. An organization's
-- rows are read and written in its own tenant context only.
ALTER TABLE legal_acceptances ENABLE ROW LEVEL SECURITY;
ALTER TABLE legal_acceptances FORCE ROW LEVEL SECURITY;
CREATE POLICY account_or_tenant_read ON legal_acceptances FOR SELECT USING (
  organization_id IS NULL
  OR organization_id = nullif(current_setting('app.org_id',true),'')::uuid
);
CREATE POLICY account_or_tenant_append ON legal_acceptances FOR INSERT WITH CHECK (
  (organization_id IS NULL AND nullif(current_setting('app.org_id',true),'') IS NULL)
  OR organization_id = nullif(current_setting('app.org_id',true),'')::uuid
);
