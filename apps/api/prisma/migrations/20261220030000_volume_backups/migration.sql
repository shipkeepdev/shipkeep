-- Backups of applications' volumes (ADR 0038, section 6, M5.3d), beside those of databases: the same
-- states, targets and schedules. What a backup copies is one or the other, and it outlives both.
ALTER TABLE backups ADD COLUMN subject varchar(8) NOT NULL DEFAULT 'database'
  CONSTRAINT backups_subject_values_check CHECK (subject IN ('database', 'volume'));
ALTER TABLE backups ALTER COLUMN subject DROP DEFAULT;
ALTER TABLE backups ADD COLUMN application_id uuid;
ALTER TABLE backups ADD COLUMN application_name varchar(40)
  CHECK (application_name ~ '^[a-z][a-z0-9-]{1,38}[a-z0-9]$');
ALTER TABLE backups ADD COLUMN volume_id uuid;
ALTER TABLE backups ADD COLUMN volume_name varchar(63)
  CHECK (volume_name ~ '^[a-z][a-z0-9-]{1,61}[a-z0-9]$');
-- The containers that use the volume are frozen while it is read.
ALTER TABLE backups ADD COLUMN pause boolean NOT NULL DEFAULT false;
ALTER TABLE backups ALTER COLUMN database_name DROP NOT NULL;
ALTER TABLE backups ALTER COLUMN engine DROP NOT NULL;
ALTER TABLE backups ALTER COLUMN major DROP NOT NULL;
ALTER TABLE backups ALTER COLUMN cpu_millis DROP NOT NULL;
ALTER TABLE backups ALTER COLUMN memory_bytes DROP NOT NULL;
ALTER TABLE backups ADD CONSTRAINT backups_subject_check CHECK (CASE subject
  WHEN 'database' THEN num_nulls(database_name, engine, major, cpu_millis, memory_bytes) = 0
    AND num_nonnulls(application_id, application_name, volume_id, volume_name) = 0 AND NOT pause
  ELSE volume_name IS NOT NULL AND (application_name IS NOT NULL OR application_id IS NULL)
    AND num_nonnulls(database_id, database_name, engine, major, cpu_millis, memory_bytes) = 0 END);

-- Targets of the composite foreign keys below.
ALTER TABLE volumes ADD CONSTRAINT volumes_organization_id_id_key UNIQUE (organization_id, id);
ALTER TABLE volumes ADD CONSTRAINT volumes_organization_id_environment_id_id_key
  UNIQUE (organization_id, environment_id, id);
ALTER TABLE backups ADD CONSTRAINT backups_volume_fkey FOREIGN KEY (organization_id, volume_id)
  REFERENCES volumes(organization_id, id) ON DELETE SET NULL (volume_id) ON UPDATE RESTRICT;
ALTER TABLE backups ADD CONSTRAINT backups_application_fkey
  FOREIGN KEY (organization_id, application_id)
  REFERENCES applications(organization_id, id) ON DELETE SET NULL (application_id) ON UPDATE RESTRICT;
-- One at a time for each volume.
CREATE UNIQUE INDEX backups_volume_underway_key ON backups(volume_id) WHERE ended_at IS NULL;
CREATE INDEX backups_volume_id_ordinal_idx ON backups(volume_id, ordinal DESC);
-- The last good one, whatever failed since.
CREATE INDEX backups_volume_succeeded_idx ON backups(volume_id, ordinal DESC)
  WHERE state = 'succeeded' AND deleted_at IS NULL;
CREATE INDEX backups_application_id_idx ON backups(application_id);

-- A volume's schedule is `volumes[].backup` of the release that serves. It goes with its volume.
ALTER TABLE backup_schedules ALTER COLUMN database_id DROP NOT NULL;
ALTER TABLE backup_schedules ADD COLUMN volume_id uuid;
ALTER TABLE backup_schedules ADD COLUMN pause boolean NOT NULL DEFAULT false;
ALTER TABLE backup_schedules ADD CONSTRAINT backup_schedules_volume_id_key UNIQUE (volume_id);
ALTER TABLE backup_schedules ADD CONSTRAINT backup_schedules_subject_check
  CHECK (num_nonnulls(database_id, volume_id) = 1 AND (volume_id IS NOT NULL OR NOT pause));
ALTER TABLE backup_schedules ADD CONSTRAINT backup_schedules_volume_fkey
  FOREIGN KEY (organization_id, environment_id, volume_id)
  REFERENCES volumes(organization_id, environment_id, id) ON DELETE CASCADE ON UPDATE RESTRICT;
