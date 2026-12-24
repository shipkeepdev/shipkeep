-- A server presents itself with a command that holds no secret, and an administrator confirms it
-- (ADR 0043). A pairing lasts an hour. Its rows go when its organization opens the next one, or with
-- the organization; the audit log keeps what was confirmed.
CREATE TABLE server_pairings (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE RESTRICT,
  -- SHA-256 of the reference that the command carries.
  reference_hash char(64) NOT NULL UNIQUE CHECK (reference_hash ~ '^[a-f0-9]{64}$'),
  state varchar(16) NOT NULL CHECK (state IN ('open', 'confirmed', 'ended')),
  wrong_codes integer NOT NULL DEFAULT 0 CHECK (wrong_codes BETWEEN 0 AND 5),
  created_at timestamptz(6) NOT NULL,
  expires_at timestamptz(6) NOT NULL CHECK (expires_at > created_at),
  UNIQUE (organization_id, id)
);
CREATE INDEX server_pairings_organization_id_expires_at_idx
  ON server_pairings (organization_id, expires_at);

-- The servers that presented themselves, three at most. `code` is what the server's own terminal
-- shows: no route of the interface returns it, and it opens nothing without an administrator's
-- password. `facts` and the host name in them are what the server says of itself.
CREATE TABLE pairing_candidates (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE RESTRICT,
  pairing_id uuid NOT NULL,
  -- SHA-256 of the secret that the server drew and keeps.
  secret_hash char(64) NOT NULL UNIQUE CHECK (secret_hash ~ '^[a-f0-9]{64}$'),
  code char(7) NOT NULL CHECK (code ~ '^[B-DF-HJ-NP-TV-XZ]{3}-[B-DF-HJ-NP-TV-XZ]{3}$'),
  source_address varchar(45),
  facts jsonb NOT NULL,
  state varchar(16) NOT NULL CHECK (state IN ('waiting', 'confirmed', 'refused')),
  name varchar(40),
  public_address varchar(45),
  presented_at timestamptz(6) NOT NULL,
  FOREIGN KEY (organization_id, pairing_id) REFERENCES server_pairings (organization_id, id)
    ON DELETE CASCADE ON UPDATE RESTRICT,
  UNIQUE (pairing_id, code),
  -- What an administrator confirmed, and only that.
  CHECK ((state = 'confirmed') = (name IS NOT NULL)),
  CHECK (public_address IS NULL OR state = 'confirmed')
);
-- One server at most is confirmed by a pairing.
CREATE UNIQUE INDEX pairing_candidates_confirmed_key
  ON pairing_candidates (pairing_id) WHERE state = 'confirmed';

ALTER TABLE server_pairings ENABLE ROW LEVEL SECURITY;
ALTER TABLE server_pairings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON server_pairings
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);

ALTER TABLE pairing_candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE pairing_candidates FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON pairing_candidates
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);

-- The purge of an account or an organization reads and changes every row (ADR 0037, section 8).
CREATE POLICY shipkeep_purge ON server_pairings TO CURRENT_USER
  USING (pg_catalog.current_setting('shipkeep.purging', true) = 'on')
  WITH CHECK (pg_catalog.current_setting('shipkeep.purging', true) = 'on');
CREATE POLICY shipkeep_purge ON pairing_candidates TO CURRENT_USER
  USING (pg_catalog.current_setting('shipkeep.purging', true) = 'on')
  WITH CHECK (pg_catalog.current_setting('shipkeep.purging', true) = 'on');

-- A server has no account: what it holds, a reference or its own secret, names one row. As for a
-- join token (ADR 0015), the hash of what it presents shows that row alone, for reading, outside any
-- tenant; what follows runs in the row's organization.
CREATE POLICY pairing_reference_lookup ON server_pairings FOR SELECT USING (
  nullif(current_setting('app.org_id',true),'') IS NULL
  AND reference_hash = nullif(current_setting('app.join_token_hash',true),'')::char(64)
);
CREATE POLICY pairing_secret_lookup ON pairing_candidates FOR SELECT USING (
  nullif(current_setting('app.org_id',true),'') IS NULL
  AND secret_hash = nullif(current_setting('app.join_token_hash',true),'')::char(64)
);
