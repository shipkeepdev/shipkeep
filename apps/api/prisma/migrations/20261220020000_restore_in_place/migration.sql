-- A restore in place of a database (ADR 0038, section 7, M5.3b). The backup goes into another volume,
-- through a container beside the one that serves; then that volume takes over, or everything goes
-- back.
ALTER TABLE databases DROP CONSTRAINT databases_state_check;
ALTER TABLE databases ADD CONSTRAINT databases_state_check CHECK (state IN
  ('creating', 'restoring', 'starting', 'restarting', 'stopping', 'updating', 'rotating',
   'switching', 'deleting', 'running', 'stopped', 'failed'));

-- `beside`: a container of a database that has no name and serves nobody, next to the placed one.
-- `leaving`: one that nothing uses any more, until its server, which may be away, has removed it.
-- Both take their room on the server, and neither is an untracked container.
ALTER TABLE allocations DROP CONSTRAINT allocations_state_check;
ALTER TABLE allocations ADD CONSTRAINT allocations_state_check
  CHECK (state IN ('placed', 'beside', 'leaving', 'stopped'));
ALTER TABLE allocations ADD CONSTRAINT allocations_beside_check
  CHECK (database_id IS NOT NULL OR state IN ('placed', 'stopped'));
-- Those to end when a server is back.
CREATE INDEX allocations_leaving_idx ON allocations(node_id) WHERE state = 'leaving';

ALTER TABLE restores
  -- The container that fills the volume, then serves from it.
  ADD COLUMN allocation_id uuid REFERENCES allocations(id) ON DELETE SET NULL ON UPDATE RESTRICT,
  -- From the switch on: what the database ran on before, where it goes back when the new volume
  -- does not run, whether it ran then, and whether its server stopped it for the switch. Otherwise it
  -- may still run there, and be written to.
  ADD COLUMN previous_allocation_id uuid
    REFERENCES allocations(id) ON DELETE SET NULL ON UPDATE RESTRICT,
  ADD COLUMN previous_volume_id uuid REFERENCES volumes(id) ON DELETE SET NULL ON UPDATE RESTRICT,
  ADD COLUMN resumes boolean NOT NULL DEFAULT false,
  ADD COLUMN previous_stopped boolean NOT NULL DEFAULT false;
CREATE INDEX restores_previous_allocation_id_idx ON restores(previous_allocation_id)
  WHERE previous_allocation_id IS NOT NULL;
