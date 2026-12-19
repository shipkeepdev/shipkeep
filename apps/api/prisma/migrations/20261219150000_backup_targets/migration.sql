-- Backup targets (ADR 0038, section 6, #229): the S3-compatible buckets an organization's backups
-- go to, each with its own age key pair. The credentials and the identity (the private half) are
-- encrypted with the organization's data key and bound to their row: the API never returns the
-- first, and returns the second once, when it creates the target.
CREATE TABLE backup_targets (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE RESTRICT,
  name varchar(64) NOT NULL CHECK (char_length(name) >= 1),
  -- Where it is. Never changed afterwards: what is in the bucket is found again by it.
  endpoint varchar(512) NOT NULL CHECK (endpoint ~ '^https://[^/?#@[:space:]]+(/[A-Za-z0-9._~-]+)*$'),
  region varchar(32) NOT NULL CHECK (region ~ '^[a-z0-9-]+$'),
  bucket varchar(63) NOT NULL CHECK (bucket ~ '^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$'),
  -- Empty, or a folder path that ends with /.
  prefix varchar(255) NOT NULL CHECK (prefix ~ '^([A-Za-z0-9._-]+/)*$'),
  -- The bucket in the path, or in the host name.
  path_style boolean NOT NULL,
  -- Who removes old backups: Shipkeep, or the bucket when its credentials cannot delete.
  retention varchar(16) NOT NULL CHECK (retention IN ('shipkeep', 'bucket')),
  is_default boolean NOT NULL,
  -- The end of the access key id, to tell which key is stored; empty for a short one.
  access_key_hint varchar(4) NOT NULL,
  credentials_enc bytea NOT NULL,
  -- Of the credentials, which are bound to it.
  version integer NOT NULL CHECK (version >= 1),
  -- The public key a server encrypts to: age's hybrid post-quantum form alone, never X25519. Its
  -- 1216 bytes make 1946 characters of Bech32, after `age1pq1` and before a checksum of 6. The
  -- length has its own check: a repetition in PostgreSQL's patterns stops at 255.
  recipient varchar(1959) NOT NULL
    CHECK (char_length(recipient) = 1959 AND recipient ~ '^age1pq1[02-9ac-hj-np-z]+$'),
  identity_enc bytea NOT NULL,
  -- When its credentials last wrote, read and deleted an object there.
  tested_at timestamptz(6) NOT NULL,
  created_at timestamptz(6) NOT NULL,
  updated_at timestamptz(6) NOT NULL,
  CONSTRAINT backup_targets_organization_id_name_key UNIQUE (organization_id, name)
);
-- At most one default per organization; the commands keep exactly one while it has any target.
CREATE UNIQUE INDEX backup_targets_organization_id_default_key ON backup_targets(organization_id)
  WHERE is_default;

ALTER TABLE backup_targets ENABLE ROW LEVEL SECURITY;
ALTER TABLE backup_targets FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON backup_targets
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);
-- The purge function's policy (ADR 0037, section 8): the migration role alone, while it purges. The
-- rows, identities included, go with their organization by cascade.
CREATE POLICY shipkeep_purge ON backup_targets TO CURRENT_USER
  USING (pg_catalog.current_setting('shipkeep.purging', true) = 'on')
  WITH CHECK (pg_catalog.current_setting('shipkeep.purging', true) = 'on');
