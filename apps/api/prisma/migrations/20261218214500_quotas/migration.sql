-- Quotas per organization and abuse limits (ADR 0037, sections 6 and 7; #621, #708). Every limit
-- has an installation default, unlimited when unset (SHIPKEEP_QUOTA_*); these tables hold the
-- overrides and what the control plane measures rather than counts.

-- An organization's own limits, set from the operator's command line (ADR 0037, section 5). A null
-- column keeps the installation's default. A lowered limit removes nothing: new work waits.
CREATE TABLE organization_quotas (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE RESTRICT,
  servers integer,
  registry_bytes bigint,
  log_bytes_per_day bigint,
  deployments_per_hour integer,
  api_requests_per_minute integer,
  updated_at timestamptz(6) NOT NULL,
  CONSTRAINT organization_quotas_servers_check CHECK (servers >= 0),
  CONSTRAINT organization_quotas_registry_bytes_check CHECK (registry_bytes >= 0),
  CONSTRAINT organization_quotas_log_bytes_per_day_check CHECK (log_bytes_per_day >= 0),
  CONSTRAINT organization_quotas_deployments_per_hour_check CHECK (deployments_per_hour >= 0),
  -- Never closes an organization's API to its own members.
  CONSTRAINT organization_quotas_api_requests_per_minute_check CHECK (api_requests_per_minute >= 1)
);

ALTER TABLE organization_quotas ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_quotas FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON organization_quotas
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);

-- What an organization uses of what is measured: the images its tags name in the registry, read
-- after each push and in the daily retention run, and its log bytes of one UTC day, written every
-- minute. `log_volume_reached_at` is when that day's volume was reached: the log view marks the
-- lines dropped after it, until the day ends.
CREATE TABLE organization_usage (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE RESTRICT,
  registry_bytes bigint NOT NULL DEFAULT 0,
  registry_measured_at timestamptz(6),
  log_day date,
  log_bytes bigint NOT NULL DEFAULT 0,
  log_volume_reached_at timestamptz(6),
  updated_at timestamptz(6) NOT NULL,
  CONSTRAINT organization_usage_registry_bytes_check CHECK (registry_bytes >= 0),
  CONSTRAINT organization_usage_log_bytes_check CHECK (log_bytes >= 0)
);

ALTER TABLE organization_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE organization_usage FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON organization_usage
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);

-- An account's own limit on the organizations it may own (ADR 0037, section 7), set from the
-- operator's command line. Null keeps SHIPKEEP_MAX_OWNED_ORGANIZATIONS.
CREATE TABLE account_limits (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE ON UPDATE RESTRICT,
  owned_organizations integer,
  updated_at timestamptz(6) NOT NULL,
  CONSTRAINT account_limits_owned_organizations_check CHECK (owned_organizations >= 0)
);

-- Fixed windows, each counted under a SHA-256 of what it counts, like the identity limits: the
-- organizations one client network created this day, and the refusals of one quota already
-- audited this hour. Expired windows are removed as new ones are counted.
CREATE TABLE quota_windows (
  key_hash char(64) PRIMARY KEY,
  hits integer NOT NULL,
  window_ends_at timestamptz(6) NOT NULL,
  CONSTRAINT quota_windows_hits_check CHECK (hits >= 0)
);
CREATE INDEX quota_windows_window_ends_at_idx ON quota_windows(window_ends_at);

-- The deployments an organization created in the last hour, which its quota counts.
CREATE INDEX deployments_organization_id_started_at_idx ON deployments(organization_id, started_at);
