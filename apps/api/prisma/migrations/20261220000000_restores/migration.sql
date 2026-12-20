-- Restores of backups (ADR 0038, section 7, #230): which backup, into which volume, and how it went.
-- What it fills is another volume than any in use, so nothing that exists changes before the end.
ALTER TABLE backups ADD CONSTRAINT backups_organization_id_id_key UNIQUE (organization_id, id);

CREATE TABLE restores (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE RESTRICT,
  -- Where the data goes. The backup may come from another environment of the organization.
  project_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  backup_id uuid NOT NULL,
  -- The database it is for, and with which it goes.
  database_id uuid NOT NULL,
  -- The volume it fills, until that one is deleted, and the name it has for its owner.
  volume_id uuid REFERENCES volumes(id) ON DELETE SET NULL ON UPDATE RESTRICT,
  volume_name varchar(63) NOT NULL CHECK (volume_name ~ '^[a-z][a-z0-9-]{1,61}[a-z0-9]$'),
  -- It takes the place of the data there is, once it is restored beside it.
  in_place boolean NOT NULL,
  -- The data goes into its volume; then, in place only, that volume takes over.
  state varchar(16) NOT NULL CHECK (state IN ('restoring', 'switching', 'succeeded', 'failed')),
  -- In fixed words: nothing a server or a storage said.
  failure varchar(512),
  -- Its volume may hold part of the backup: no other restore starts on it.
  soiled boolean NOT NULL DEFAULT false,
  -- The action of its server that reads the archive, whose addresses are signed while it lasts.
  action_id uuid,
  created_at timestamptz(6) NOT NULL,
  updated_at timestamptz(6) NOT NULL,
  ended_at timestamptz(6),
  -- The order they were asked in, whatever the clock said: the last one decides what comes next.
  ordinal bigint GENERATED ALWAYS AS IDENTITY,
  CONSTRAINT restores_ended_check
    CHECK ((state IN ('succeeded', 'failed')) = (ended_at IS NOT NULL)),
  CONSTRAINT restores_failed_check CHECK ((state = 'failed') = (failure IS NOT NULL)),
  CONSTRAINT restores_soiled_check CHECK (state = 'failed' OR NOT soiled),
  CONSTRAINT restores_switching_check CHECK (state <> 'switching' OR in_place),
  -- A backup that is removed keeps its row, and is never removed while it is restored. Checked once
  -- the statement that deletes the organization has deleted both.
  CONSTRAINT restores_backup_fkey FOREIGN KEY (organization_id, backup_id)
    REFERENCES backups(organization_id, id) ON DELETE NO ACTION ON UPDATE RESTRICT,
  CONSTRAINT restores_environment_fkey FOREIGN KEY (organization_id, project_id, environment_id)
    REFERENCES environments(organization_id, project_id, id) ON DELETE NO ACTION ON UPDATE RESTRICT,
  CONSTRAINT restores_database_fkey FOREIGN KEY (organization_id, environment_id, database_id)
    REFERENCES databases(organization_id, environment_id, id) ON DELETE CASCADE ON UPDATE RESTRICT
);
-- One at a time for each volume of what it restores.
CREATE UNIQUE INDEX restores_underway_key ON restores(database_id, volume_name)
  WHERE ended_at IS NULL;
CREATE INDEX restores_database_id_ordinal_idx ON restores(database_id, ordinal DESC);
-- Those that read a backup, which nothing removes meanwhile.
CREATE INDEX restores_backup_underway_idx ON restores(backup_id) WHERE ended_at IS NULL;
CREATE INDEX restores_action_id_idx ON restores(action_id);

ALTER TABLE restores ENABLE ROW LEVEL SECURITY;
ALTER TABLE restores FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON restores
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);
-- The purge function's policy (ADR 0037, section 8): the rows go with their organization by cascade.
CREATE POLICY shipkeep_purge ON restores TO CURRENT_USER
  USING (pg_catalog.current_setting('shipkeep.purging', true) = 'on')
  WITH CHECK (pg_catalog.current_setting('shipkeep.purging', true) = 'on');
