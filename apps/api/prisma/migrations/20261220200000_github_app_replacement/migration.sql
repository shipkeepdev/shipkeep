-- Replacing an organization's GitHub App (ADR 0031, #844). The flow an owner confirmed names the App
-- it replaces. Null for an organization's first App.
ALTER TABLE github_app_flows ADD COLUMN replaces_app_id bigint CHECK (replaces_app_id > 0);

-- The runtime role deletes an App, and so its encrypted credentials, in one case only: a confirmed
-- flow of that organization replaces that very App.
CREATE POLICY github_apps_delete_replaced ON github_apps AS RESTRICTIVE FOR DELETE
  USING (EXISTS (
    SELECT 1 FROM github_app_flows f
    WHERE f.organization_id = github_apps.organization_id AND f.replaces_app_id = github_apps.app_id
  ));
