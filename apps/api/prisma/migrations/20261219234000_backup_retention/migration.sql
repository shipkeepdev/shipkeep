-- Backups that retention or a person removed (ADR 0038, section 6, M5.2e). The row stays, hidden:
-- it says where the archive was, for the operation that removes it and for the export.
ALTER TABLE backups ADD COLUMN deleted_at timestamptz(6);
ALTER TABLE backups ADD CONSTRAINT backups_deleted_check
  CHECK (deleted_at IS NULL OR ended_at IS NOT NULL);
-- The order they were asked in, which no clock set back or forward changes: retention keeps the
-- latest ones, and must not take an old one for them.
ALTER TABLE backups ADD COLUMN ordinal bigint GENERATED ALWAYS AS IDENTITY;

-- The last good one of a database, whatever failed since, and those a schedule keeps.
DROP INDEX backups_database_succeeded_idx;
CREATE INDEX backups_database_succeeded_idx ON backups(database_id, ordinal DESC)
  WHERE state = 'succeeded' AND deleted_at IS NULL;
CREATE INDEX backups_schedule_succeeded_idx ON backups(schedule_id, ordinal DESC)
  WHERE state = 'succeeded' AND deleted_at IS NULL;
-- The list of a database, and that of an environment, where those of deleted databases are.
DROP INDEX backups_database_id_created_at_idx;
CREATE INDEX backups_database_id_ordinal_idx ON backups(database_id, ordinal DESC);
CREATE INDEX backups_environment_id_ordinal_idx ON backups(environment_id, ordinal DESC);
