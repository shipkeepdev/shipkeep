-- Several GitHub Apps per organization (ADR 0042), one for each GitHub account it deploys from. An
-- App's identifier on GitHub stays unique here: one App belongs to one organization.
ALTER TABLE github_apps DROP CONSTRAINT github_apps_pkey;
ALTER TABLE github_apps ADD CONSTRAINT github_apps_pkey PRIMARY KEY (organization_id, app_id);

-- Each owner has a flow of their own under way.
ALTER TABLE github_app_flows DROP CONSTRAINT github_app_flows_pkey;
ALTER TABLE github_app_flows ADD CONSTRAINT github_app_flows_pkey PRIMARY KEY (organization_id, user_id);

-- The App each installation is of: the only one whose key opens it, and whose deliveries change it.
-- Null once that App was replaced or removed, when the installation is a tombstone.
ALTER TABLE github_installations ADD COLUMN app_id bigint;
-- Those in place are of the organization's App, the only one there was. The owner of these tables
-- may not be a superuser, and would then update no row in silence.
ALTER TABLE github_apps NO FORCE ROW LEVEL SECURITY;
ALTER TABLE github_installations NO FORCE ROW LEVEL SECURITY;
UPDATE github_installations i SET app_id = a.app_id
  FROM github_apps a
  WHERE a.organization_id = i.organization_id AND i.deleted_at IS NULL;
ALTER TABLE github_apps FORCE ROW LEVEL SECURITY;
ALTER TABLE github_installations FORCE ROW LEVEL SECURITY;
ALTER TABLE github_installations ADD CONSTRAINT github_installations_app_fkey
  FOREIGN KEY (organization_id, app_id) REFERENCES github_apps(organization_id, app_id)
  ON DELETE SET NULL (app_id) ON UPDATE RESTRICT;
CREATE INDEX github_installations_organization_id_app_id_idx
  ON github_installations(organization_id, app_id);

-- The runtime role deletes an App, and so its encrypted credentials, in two cases only: a confirmed
-- flow of that organization replaces that very App, or the confirmation of its removal was spent.
DROP POLICY github_apps_delete_replaced ON github_apps;
CREATE POLICY github_apps_delete_confirmed ON github_apps AS RESTRICTIVE FOR DELETE
  USING (
    EXISTS (
      SELECT 1 FROM github_app_flows f
      WHERE f.organization_id = github_apps.organization_id AND f.replaces_app_id = github_apps.app_id
    )
    OR EXISTS (
      SELECT 1 FROM confirmation_tokens c
      WHERE c.organization_id = github_apps.organization_id AND c.action = 'github_app.remove'
        AND c.target = github_apps.app_id::text AND c.used_at IS NOT NULL
    )
  );
