-- The operations of a managed database (ADR 0038, M5.1d): what it does, and how its last operation
-- went. Creating, starting, restarting and stopping are under way; each ends running, stopped, or
-- failed with its reason. No database exists yet, so these columns need no default.
ALTER TABLE databases
  ADD COLUMN state varchar(16) NOT NULL CHECK (state IN
    ('creating', 'starting', 'restarting', 'stopping', 'running', 'stopped', 'failed')),
  ADD COLUMN failure varchar(512),
  -- Counts its operations: the actions of each one have keys of their own.
  ADD COLUMN operation integer NOT NULL CHECK (operation > 0),
  ADD COLUMN operation_at timestamptz(6) NOT NULL,
  ADD CONSTRAINT databases_failure_check CHECK ((state = 'failed') = (failure IS NOT NULL));
