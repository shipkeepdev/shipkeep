-- The minor update of a managed database (ADR 0038, section 2, M5.1f): the same version's newer
-- image on the same volume, and the previous image back when the newer one does not run.
ALTER TABLE databases DROP CONSTRAINT databases_state_check;
ALTER TABLE databases ADD CONSTRAINT databases_state_check CHECK (state IN
  ('creating', 'starting', 'restarting', 'stopping', 'updating', 'running', 'stopped', 'failed'));
-- While an update is under way, image is the newer one, and this the one it goes back to.
ALTER TABLE databases
  ADD COLUMN previous_image varchar(512) CHECK (previous_image ~ '@sha256:[0-9a-f]{64}$'),
  -- Why the last update was undone, until the next one.
  ADD COLUMN update_failure varchar(512),
  ADD CONSTRAINT databases_updating_check
    CHECK ((state = 'updating') = (previous_image IS NOT NULL));
