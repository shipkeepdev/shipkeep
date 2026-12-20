-- A backup restored into a new database (ADR 0038, section 7, M5.3b): the database is created, and
-- is `restoring` until it holds all of the backup. `restores` says which one.
ALTER TABLE databases DROP CONSTRAINT databases_state_check;
ALTER TABLE databases ADD CONSTRAINT databases_state_check CHECK (state IN
  ('creating', 'restoring', 'starting', 'restarting', 'stopping', 'updating', 'rotating',
   'deleting', 'running', 'stopped', 'failed'));

-- What the database had when it was backed up, which the new one gets unless told otherwise: the
-- database itself may be deleted by then. Those of a backup made before are the defaults of a new
-- database; no release has made any.
ALTER TABLE backups
  ADD COLUMN cpu_millis integer NOT NULL DEFAULT 1000 CHECK (cpu_millis > 0),
  ADD COLUMN memory_bytes bigint NOT NULL DEFAULT 1073741824 CHECK (memory_bytes > 0),
  ADD COLUMN disk_bytes bigint NOT NULL DEFAULT 10737418240 CHECK (disk_bytes > 0);
ALTER TABLE backups
  ALTER COLUMN cpu_millis DROP DEFAULT,
  ALTER COLUMN memory_bytes DROP DEFAULT,
  ALTER COLUMN disk_bytes DROP DEFAULT;
