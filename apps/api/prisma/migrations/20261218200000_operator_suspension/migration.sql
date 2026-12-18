-- The operator's suspensions (ADR 0037, sections 5 and 7, #707). They are reversible: nothing
-- they touch is removed, and a suspension's end puts back what it held.

-- An account: its status becomes `suspended`, with the reason code owners and the account see.
-- Its security version is untouched, so its sessions and tokens work again once it ends.
ALTER TABLE users
  ADD COLUMN suspension_reason varchar(16),
  ADD COLUMN suspended_at timestamptz(6);
-- Every status the accounts know, `deleting` (#722, 20261218200000_account_deletion, which sorts
-- and runs first) included: this rewrite must never drop one a row may already hold.
ALTER TABLE users DROP CONSTRAINT users_status;
ALTER TABLE users
  ADD CONSTRAINT users_status
    CHECK (status IN ('pending', 'active', 'suspended', 'disabled', 'deleting')),
  ADD CONSTRAINT users_suspension_reason
    CHECK (suspension_reason IN ('abuse', 'terms', 'legal', 'request', 'security')),
  ADD CONSTRAINT users_suspension CHECK (
    (status = 'suspended') = (suspension_reason IS NOT NULL)
    AND (suspension_reason IS NULL) = (suspended_at IS NULL)
  );

-- An organization: suspended on its own, by the operator, with its reason; and suspended with the
-- account that alone owned it when that account was suspended. Each ends on its own.
ALTER TABLE organizations
  ADD COLUMN suspension_reason varchar(16),
  ADD COLUMN suspended_at timestamptz(6),
  ADD COLUMN suspended_with_account uuid
    REFERENCES users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT organizations_suspension_reason
    CHECK (suspension_reason IN ('abuse', 'terms', 'legal', 'request', 'security')),
  ADD CONSTRAINT organizations_suspension
    CHECK ((suspension_reason IS NULL) = (suspended_at IS NULL));
CREATE INDEX organizations_suspended_with_account_idx ON organizations(suspended_with_account)
  WHERE suspended_with_account IS NOT NULL;

-- The operator's command line reads across organizations: the usage report lists them, an
-- account's suspension finds those it alone owns, and `audit system` reads the events of no
-- organization, which no role could read so far (SPEC 4). SELECT only, and only outside any
-- tenant context: every change still runs in its organization's own. The API process never sets
-- `app.operator` (PrismaUnitOfWork.runOperator refuses outside the command line).
CREATE POLICY operator_read ON organizations FOR SELECT USING (
  nullif(current_setting('app.org_id',true),'') IS NULL
  AND current_setting('app.operator',true) = 'on'
);
CREATE POLICY operator_read ON memberships FOR SELECT USING (
  nullif(current_setting('app.org_id',true),'') IS NULL
  AND current_setting('app.operator',true) = 'on'
);
CREATE POLICY operator_read ON audit_events FOR SELECT USING (
  organization_id IS NULL
  AND nullif(current_setting('app.org_id',true),'') IS NULL
  AND current_setting('app.operator',true) = 'on'
);
