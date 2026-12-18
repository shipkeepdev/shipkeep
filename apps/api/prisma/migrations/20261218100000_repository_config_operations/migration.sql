-- Repository configuration changes become durable external operations (ADR 0036, #600): the
-- change written to GitHub is recorded before it is made, and audited once after, whatever fails
-- between. Only the closed list of kinds grows; the table and its rules stay as they are.

ALTER TABLE external_operations DROP CONSTRAINT external_operations_kind_check;
ALTER TABLE external_operations ADD CONSTRAINT external_operations_kind_check
  CHECK (kind IN ('registry_tag_deletion', 'repository_config_change'));
