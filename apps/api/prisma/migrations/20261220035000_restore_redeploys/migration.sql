-- The applications that a restore in place leaves apart from their database (ADR 0038, section 7):
-- without the private network they run where it does, so once it moved to another server what they
-- serve is deployed again, with the trigger `restore`. A person may ask for one too.
ALTER TABLE deployments DROP CONSTRAINT deployments_trigger_check;
ALTER TABLE deployments ADD CONSTRAINT deployments_trigger_check
  CHECK (trigger IN ('manual', 'webhook', 'rollback', 'rotation', 'restore'));

-- `redeploying`: the restored data serves, and those applications are deployed again. `incomplete`:
-- it serves, and some of them do not reach it.
ALTER TABLE restores DROP CONSTRAINT restores_state_check;
ALTER TABLE restores ADD CONSTRAINT restores_state_check CHECK (state IN
  ('restoring', 'switching', 'redeploying', 'succeeded', 'incomplete', 'failed'));
ALTER TABLE restores DROP CONSTRAINT restores_ended_check;
ALTER TABLE restores ADD CONSTRAINT restores_ended_check
  CHECK ((state IN ('succeeded', 'incomplete', 'failed')) = (ended_at IS NOT NULL));
ALTER TABLE restores DROP CONSTRAINT restores_failed_check;
ALTER TABLE restores ADD CONSTRAINT restores_failed_check
  CHECK ((state IN ('incomplete', 'failed')) = (failure IS NOT NULL));
ALTER TABLE restores DROP CONSTRAINT restores_switching_check;
ALTER TABLE restores ADD CONSTRAINT restores_switching_check
  CHECK (state NOT IN ('switching', 'redeploying', 'incomplete') OR in_place);
-- Since when the restored data serves: the deployments that the restore asks for come after it.
ALTER TABLE restores ADD COLUMN served_at timestamptz(6);
-- Those left apart, each with the reason as a code and in words.
ALTER TABLE restores ADD COLUMN applications jsonb;
ALTER TABLE restores ADD CONSTRAINT restores_applications_check
  CHECK ((state = 'incomplete') = (applications IS NOT NULL));
