-- Exporting an organization (ADR 0037, section 8, #710): one export an hour per organization.
ALTER TABLE organizations ADD COLUMN exported_at timestamptz(6);
