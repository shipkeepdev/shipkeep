-- The domain under which a server gives its applications an address (ADR 0039, section 3): a
-- wildcard DNS record points at that server alone, so two servers of an organization cannot have
-- the same one. The API validates the name; the database bounds it. A removed server has none. The
-- table keeps its tenant row security and runtime grants.
ALTER TABLE nodes ADD COLUMN application_domain varchar(189);
ALTER TABLE nodes ADD CONSTRAINT nodes_application_domain_name CHECK (
  application_domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$'
);
CREATE UNIQUE INDEX nodes_organization_id_application_domain_key
  ON nodes(organization_id, application_domain);
