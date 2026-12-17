-- Durable external operations (ADR 0036). A change PostgreSQL cannot roll back, such as a tag
-- deleted from the registry, is recorded as pending before it is made, as applied with what the
-- outside world answered, then as completed in the transaction that audits it. It may also end
-- abandoned (known not to have happened) or unverified (its outcome stayed unknowable). Every
-- state change is a conditional update from the state it expects. Ended rows are kept 30 days.

CREATE TABLE external_operations (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE RESTRICT,
  kind varchar(40) NOT NULL,
  -- The application the change is for, of the same organization; null once it is deleted, while
  -- the operation and its intent stay as history.
  application_id uuid,
  intent jsonb NOT NULL,
  state varchar(16) NOT NULL DEFAULT 'pending',
  result jsonb,
  attempts integer NOT NULL DEFAULT 0,
  -- Until when the attempt applying it holds it: two attempts never apply it at once.
  claimed_until timestamptz(6),
  created_at timestamptz(6) NOT NULL,
  updated_at timestamptz(6) NOT NULL,
  ended_at timestamptz(6),
  CONSTRAINT external_operations_kind_check CHECK (kind IN ('registry_tag_deletion')),
  CONSTRAINT external_operations_state_check
    CHECK (state IN ('pending', 'applied', 'completed', 'abandoned', 'unverified')),
  CONSTRAINT external_operations_ended_check
    CHECK ((state IN ('completed', 'abandoned', 'unverified')) = (ended_at IS NOT NULL)),
  -- An applied or completed operation holds what the outside world answered.
  CONSTRAINT external_operations_result_check
    CHECK (state NOT IN ('applied', 'completed') OR result IS NOT NULL),
  CONSTRAINT external_operations_attempts_check CHECK (attempts >= 0),
  CONSTRAINT external_operations_application_fkey
    FOREIGN KEY (organization_id, application_id) REFERENCES applications(organization_id, id)
    ON DELETE SET NULL (application_id) ON UPDATE RESTRICT
);
CREATE INDEX external_operations_organization_id_ended_at_idx
  ON external_operations(organization_id, ended_at);

ALTER TABLE external_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_operations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON external_operations
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);
