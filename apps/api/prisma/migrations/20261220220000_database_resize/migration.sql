-- The size of a managed database changes (ADR 0038, sections 2 and 9, #814): its container is made
-- again with another CPU and memory on the same volume, and as it was when that one does not run.
ALTER TABLE databases DROP CONSTRAINT databases_state_check;
ALTER TABLE databases ADD CONSTRAINT databases_state_check CHECK (state IN
  ('creating', 'restoring', 'starting', 'restarting', 'stopping', 'updating', 'resizing',
   'rotating', 'switching', 'deleting', 'running', 'stopped', 'failed'));
ALTER TABLE databases
  -- While a resize is under way, the size it goes back to. Its server keeps room for both meanwhile.
  ADD COLUMN previous_cpu_millis integer CHECK (previous_cpu_millis > 0),
  ADD COLUMN previous_memory_bytes bigint CHECK (previous_memory_bytes > 0),
  ADD COLUMN previous_disk_bytes bigint CHECK (previous_disk_bytes > 0),
  -- Why the last resize was undone, until the next one.
  ADD COLUMN resize_failure varchar(512),
  -- The disk it was created with, once it has another: what an engine reads once follows that one.
  ADD COLUMN created_disk_bytes bigint CHECK (created_disk_bytes > 0),
  ADD CONSTRAINT databases_resizing_check
    CHECK (num_nonnulls(previous_cpu_millis, previous_memory_bytes, previous_disk_bytes)
      = CASE WHEN state = 'resizing' THEN 3 ELSE 0 END);
