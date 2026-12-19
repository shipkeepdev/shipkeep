-- The rotation of a managed database's password (ADR 0038, section 4, M5.1f): a second login beside
-- the one in use, each application deployed again, then the old one removed.
ALTER TABLE databases DROP CONSTRAINT databases_state_check;
ALTER TABLE databases ADD CONSTRAINT databases_state_check CHECK (state IN
  ('creating', 'starting', 'restarting', 'stopping', 'updating', 'rotating', 'running', 'stopped',
   'failed'));
ALTER TABLE databases
  -- The rotation under way, or the last one, removes the old password first: it leaked.
  ADD COLUMN rotation_cuts boolean NOT NULL DEFAULT false,
  -- Why the last rotation did not finish, until the next one.
  ADD COLUMN rotation_failure varchar(512);

-- Since when containers are given a login: null while the engine may not know it yet.
ALTER TABLE database_logins ADD COLUMN given_from timestamptz(6);
UPDATE database_logins SET given_from = created_at;
ALTER TABLE database_logins ADD CONSTRAINT database_logins_retired_check
  CHECK (retired_at IS NULL OR given_from IS NOT NULL);
DROP INDEX database_logins_current_key;
CREATE UNIQUE INDEX database_logins_current_key ON database_logins(database_id)
  WHERE retired_at IS NULL AND given_from IS NOT NULL;
CREATE UNIQUE INDEX database_logins_pending_key ON database_logins(database_id)
  WHERE given_from IS NULL;

-- The login that containers are given never goes by itself, whatever asks for it. It goes with its
-- database, by cascade, and with the purge of its organization.
CREATE POLICY database_logins_delete_unused ON database_logins AS RESTRICTIVE FOR DELETE
  USING (retired_at IS NOT NULL OR given_from IS NULL
    OR pg_catalog.current_setting('shipkeep.purging', true) = 'on');

-- The deployment of the serving release again, so that its containers get the new password.
ALTER TABLE deployments DROP CONSTRAINT deployments_trigger_check;
ALTER TABLE deployments ADD CONSTRAINT deployments_trigger_check
  CHECK (trigger IN ('manual', 'webhook', 'rollback', 'rotation'));
