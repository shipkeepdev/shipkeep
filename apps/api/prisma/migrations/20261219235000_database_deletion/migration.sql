-- The confirmed deletion of a managed database (ADR 0038, section 8, M5.1f): its server removes the
-- container and the volume, then the rows go.
ALTER TABLE databases DROP CONSTRAINT databases_state_check;
ALTER TABLE databases ADD CONSTRAINT databases_state_check CHECK (state IN
  ('creating', 'starting', 'restarting', 'stopping', 'updating', 'rotating', 'deleting', 'running',
   'stopped', 'failed'));

-- While it is deleted, the confirmation its server checks before it removes the volume (SPEC 3.6),
-- encrypted through EnvelopeService: signed when the person confirmed, sent with the last step.
ALTER TABLE databases
  ADD COLUMN removal_confirmation_enc bytea,
  ADD CONSTRAINT databases_removal_confirmation_check
    CHECK (removal_confirmation_enc IS NULL OR state = 'deleting');

-- A database whose deletion nobody confirmed never goes, whatever asks for it. The purge of a
-- deleted organization, whose servers are all removed, takes every row.
CREATE POLICY databases_delete_confirmed ON databases AS RESTRICTIVE FOR DELETE
  USING (state = 'deleting'
    OR pg_catalog.current_setting('shipkeep.purging', true) = 'on');
