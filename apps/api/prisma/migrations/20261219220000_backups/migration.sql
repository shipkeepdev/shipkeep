-- Backups of managed databases (ADR 0038, section 6, #229): where each archive is, how its backup
-- went, and the 32 random bytes that its first line carries, encrypted with the organization's data
-- key. A restore refuses an archive that does not start with them.
ALTER TABLE backup_targets ADD CONSTRAINT backup_targets_organization_id_id_key
  UNIQUE (organization_id, id);

CREATE TABLE backups (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE RESTRICT,
  project_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  -- What it copies. A backup outlives its database, so what a restore needs of it is here too.
  database_id uuid,
  database_name varchar(40) NOT NULL CHECK (database_name ~ '^[a-z][a-z0-9-]{1,38}[a-z0-9]$'),
  engine varchar(16) NOT NULL CHECK (engine IN ('postgresql')),
  major varchar(8) NOT NULL CHECK (major ~ '^[0-9]{1,3}(\.[0-9]{1,3})?$'),
  -- Where its archive is, also once the target is gone: the recovery key still opens it there.
  target_id uuid,
  endpoint varchar(512) NOT NULL,
  bucket varchar(63) NOT NULL,
  -- Of the attempt under way, or of the last one.
  object_key varchar(1024) NOT NULL
    CHECK (object_key ~ '^([A-Za-z0-9_-][A-Za-z0-9._-]*/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$'),
  -- Its upload is started, its server copies, the upload is completed; or the next attempt waits.
  state varchar(16) NOT NULL CHECK (state IN
    ('starting', 'copying', 'completing', 'waiting', 'succeeded', 'failed', 'cancelled')),
  -- Why the last attempt failed, as a code.
  failure varchar(32) CHECK (failure ~ '^[a-z_]+$'),
  attempt integer NOT NULL CHECK (attempt >= 1),
  -- Since when someone gave it up; it ends once nothing writes to the bucket any more.
  cancelled_at timestamptz(6),
  retry_at timestamptz(6),
  -- The external operation of the attempt (ADR 0036), and the action of its server.
  operation_id uuid,
  action_id uuid,
  upload_id varchar(1024),
  secret_enc bytea NOT NULL,
  part_size_bytes integer NOT NULL CHECK (part_size_bytes BETWEEN 16777216 AND 67108864),
  -- Of the archive, as its server sent it: encrypted.
  size_bytes bigint CHECK (size_bytes > 0),
  sha256 varchar(64) CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  parts integer CHECK (parts BETWEEN 1 AND 10000),
  created_at timestamptz(6) NOT NULL,
  updated_at timestamptz(6) NOT NULL,
  ended_at timestamptz(6),
  CONSTRAINT backups_ended_check
    CHECK ((state IN ('succeeded', 'failed', 'cancelled')) = (ended_at IS NOT NULL)),
  CONSTRAINT backups_failed_check CHECK (state NOT IN ('failed', 'waiting') OR failure IS NOT NULL),
  CONSTRAINT backups_waiting_check CHECK ((state = 'waiting') = (retry_at IS NOT NULL)),
  CONSTRAINT backups_archive_check CHECK (state NOT IN ('completing', 'succeeded')
    OR num_nulls(upload_id, size_bytes, sha256, parts) = 0),
  -- Checked once the statement that deletes the organization has deleted both.
  CONSTRAINT backups_environment_fkey FOREIGN KEY (organization_id, project_id, environment_id)
    REFERENCES environments(organization_id, project_id, id) ON DELETE NO ACTION ON UPDATE RESTRICT,
  CONSTRAINT backups_database_fkey FOREIGN KEY (organization_id, database_id)
    REFERENCES databases(organization_id, id) ON DELETE SET NULL (database_id) ON UPDATE RESTRICT,
  CONSTRAINT backups_target_fkey FOREIGN KEY (organization_id, target_id)
    REFERENCES backup_targets(organization_id, id) ON DELETE SET NULL (target_id) ON UPDATE RESTRICT
);
-- One at a time for each database.
CREATE UNIQUE INDEX backups_database_underway_key ON backups(database_id) WHERE ended_at IS NULL;
CREATE INDEX backups_database_id_created_at_idx ON backups(database_id, created_at DESC);
-- The last good one, whatever failed since.
CREATE INDEX backups_database_succeeded_idx ON backups(database_id, ended_at DESC)
  WHERE state = 'succeeded';
CREATE INDEX backups_target_id_idx ON backups(target_id);
CREATE INDEX backups_action_id_idx ON backups(action_id);

ALTER TABLE backups ENABLE ROW LEVEL SECURITY;
ALTER TABLE backups FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON backups
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);
-- The purge function's policy (ADR 0037, section 8): the rows go with their organization by
-- cascade. The archives stay in the customer's bucket.
CREATE POLICY shipkeep_purge ON backups TO CURRENT_USER
  USING (pg_catalog.current_setting('shipkeep.purging', true) = 'on')
  WITH CHECK (pg_catalog.current_setting('shipkeep.purging', true) = 'on');
