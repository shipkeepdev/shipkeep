-- Restore tests (ADR 0038, section 7, #230): once a week, the good backup a schedule just made goes
-- into a scratch database, its tables are counted, and nothing of it is left.

-- What its server counted while it made the backup. Null when it did not, or when they changed.
ALTER TABLE backups ADD COLUMN tables bigint CHECK (tables >= 0);
ALTER TABLE backups ADD CONSTRAINT backups_tables_subject_check
  CHECK (subject = 'database' OR tables IS NULL);

-- Since when one of its backups is tested every week; null while none is. Off until someone asks for
-- it: a bucket can charge for what is read.
ALTER TABLE backup_schedules ADD COLUMN restore_tests_since timestamptz(6);
-- The files of a volume have no engine to say that they came back.
ALTER TABLE backup_schedules ADD CONSTRAINT backup_schedules_restore_tests_check
  CHECK (volume_id IS NULL OR restore_tests_since IS NULL);

CREATE TABLE restore_tests (
  -- A backup is tested once at most.
  backup_id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE RESTRICT,
  -- The database that was backed up, until it is deleted: its last test says when the next one is.
  database_id uuid,
  -- The server of that database, and what the test makes there: in no other list, since it goes.
  node_id uuid NOT NULL,
  container varchar(63) NOT NULL CHECK (container ~ '^sk-[a-z0-9-]{1,60}$'),
  volume varchar(63) NOT NULL CHECK (volume ~ '^sk-[a-z0-9-]{1,60}$'),
  -- The room it keeps there until it is gone.
  cpu_millis integer NOT NULL CHECK (cpu_millis > 0),
  memory_bytes bigint NOT NULL CHECK (memory_bytes > 0),
  disk_bytes bigint NOT NULL CHECK (disk_bytes > 0),
  -- What it found. `skipped`: it did not run, and says nothing of the backup.
  state varchar(16) NOT NULL CHECK (state IN ('running', 'passed', 'failed', 'skipped')),
  -- Why, as a code.
  reason varchar(32) CHECK (reason ~ '^[a-z_]+$'),
  expected_tables bigint CHECK (expected_tables >= 0),
  found_tables bigint CHECK (found_tables >= 0),
  -- The action of its server that reads the archive, whose addresses are signed while it lasts.
  action_id uuid,
  created_at timestamptz(6) NOT NULL,
  updated_at timestamptz(6) NOT NULL,
  -- When the answer was known, then when nothing of it was left on the server.
  ended_at timestamptz(6),
  cleared_at timestamptz(6),
  -- The order they were started in, whatever the clock said.
  ordinal bigint GENERATED ALWAYS AS IDENTITY,
  CONSTRAINT restore_tests_ended_check CHECK ((state = 'running') = (ended_at IS NULL)),
  CONSTRAINT restore_tests_cleared_check CHECK (ended_at IS NOT NULL OR cleared_at IS NULL),
  CONSTRAINT restore_tests_explained_check
    CHECK ((state IN ('failed', 'skipped')) = (reason IS NOT NULL)),
  CONSTRAINT restore_tests_organization_id_backup_id_key UNIQUE (organization_id, backup_id),
  -- A backup that is removed keeps its row. Checked once the statement that deletes the organization
  -- has deleted both.
  CONSTRAINT restore_tests_backup_fkey FOREIGN KEY (organization_id, backup_id)
    REFERENCES backups(organization_id, id) ON DELETE NO ACTION ON UPDATE RESTRICT,
  -- A server that is removed keeps its row too: only the purge of its organization deletes it.
  CONSTRAINT restore_tests_node_fkey FOREIGN KEY (organization_id, node_id)
    REFERENCES nodes(organization_id, id) ON DELETE CASCADE ON UPDATE RESTRICT,
  CONSTRAINT restore_tests_database_fkey FOREIGN KEY (organization_id, database_id)
    REFERENCES databases(organization_id, id) ON DELETE SET NULL (database_id) ON UPDATE RESTRICT
);
-- One at a time for each database.
CREATE UNIQUE INDEX restore_tests_underway_key ON restore_tests(database_id)
  WHERE cleared_at IS NULL;
CREATE INDEX restore_tests_database_id_ordinal_idx ON restore_tests(database_id, ordinal DESC);
-- Those that left something on a server, which keeps its room for them.
CREATE INDEX restore_tests_uncleared_idx ON restore_tests(organization_id, node_id)
  WHERE cleared_at IS NULL;
CREATE INDEX restore_tests_action_id_idx ON restore_tests(action_id);

ALTER TABLE restore_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE restore_tests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON restore_tests
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);
-- The purge function's policy (ADR 0037, section 8): the rows go with their organization by cascade.
CREATE POLICY shipkeep_purge ON restore_tests TO CURRENT_USER
  USING (pg_catalog.current_setting('shipkeep.purging', true) = 'on')
  WITH CHECK (pg_catalog.current_setting('shipkeep.purging', true) = 'on');
