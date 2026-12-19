-- `deploy.strategy: recreate` (ADR 0038, issue #732): the previous release stops, in the new state
-- `stopping`, before the new one starts. Like a stop, it is part of the plan fixed when the
-- deployment is queued. Every deployment stored before this migration is a rolling one.
ALTER TABLE deployments DROP CONSTRAINT deployments_state_check;
ALTER TABLE deployments ADD CONSTRAINT deployments_state_check
  CHECK (state IN ('queued','building','built','stopping','releasing','scheduling','starting',
    'health_checking','switching','draining','succeeded','failed','cancelled','rolled_back'));
ALTER TABLE deployments ADD COLUMN plan_recreate boolean NOT NULL DEFAULT false;
ALTER TABLE deployments ADD CONSTRAINT deployments_plan_recreate_check
  CHECK (NOT plan_recreate OR (NOT plan_stop AND plan_maintenance IS NULL));

-- A recreate deployment that failed or was cancelled before its switch was over puts the previous
-- release back. Until then it holds its application as an unfinished deployment does, so that no
-- other deployment starts a release beside it.
ALTER TABLE deployments ADD COLUMN restoring boolean NOT NULL DEFAULT false;
ALTER TABLE deployments ADD CONSTRAINT deployments_restoring_check
  CHECK (NOT restoring OR (plan_recreate AND state IN ('failed','cancelled')));
DROP INDEX deployments_one_active_key;
CREATE UNIQUE INDEX deployments_one_active_key ON deployments(application_id)
  WHERE restoring OR state NOT IN ('succeeded','failed','cancelled','rolled_back');
