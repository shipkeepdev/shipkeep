-- The addresses that `auto_domain` gives an application (ADR 0039, section 3). Its label is given
-- once, and no other application of the organization has it. A hostname that a placement gave stays
-- the application's until a later placement gives it no more, whatever its configuration lists.
-- Both tables keep their tenant row security and runtime grants.
ALTER TABLE applications ADD COLUMN address_label varchar(63);
ALTER TABLE applications ADD CONSTRAINT applications_address_label_name CHECK (
  address_label ~ '^[a-z][a-z0-9-]{1,61}[a-z0-9]$'
);
CREATE UNIQUE INDEX applications_organization_id_address_label_key
  ON applications(organization_id, address_label);
ALTER TABLE domains ADD COLUMN automatic boolean NOT NULL DEFAULT false;
