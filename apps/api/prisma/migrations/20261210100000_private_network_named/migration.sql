-- The version of the first private network set that named an environment's /27 (ADR 0034). A
-- server that holds it, or a later one, has its routed network in its set: only then may a
-- deployment create that network there, which the agent refuses otherwise.
ALTER TABLE environment_subnets ADD COLUMN named_version bigint;
ALTER TABLE environment_subnets
  ADD CONSTRAINT environment_subnets_named_version_check CHECK (named_version > 0);
