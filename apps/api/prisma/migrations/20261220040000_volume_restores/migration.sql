-- Restores of applications' volumes (ADR 0038, section 7, M5.3d), beside those of databases. The data
-- goes into a new volume; the deployment that brings it there then starts the application on it.
ALTER TABLE restores ALTER COLUMN database_id DROP NOT NULL;
ALTER TABLE restores ADD COLUMN application_id uuid;
ALTER TABLE restores ADD COLUMN deployment_id uuid;
ALTER TABLE restores ADD CONSTRAINT restores_owner_check
  CHECK (num_nonnulls(database_id, application_id) = 1
    AND (application_id IS NULL) = (deployment_id IS NULL)
    AND (application_id IS NULL OR in_place));
ALTER TABLE restores ADD CONSTRAINT restores_application_fkey
  FOREIGN KEY (organization_id, environment_id, application_id)
  REFERENCES applications(organization_id, environment_id, id)
  ON DELETE CASCADE ON UPDATE RESTRICT;
ALTER TABLE restores ADD CONSTRAINT restores_deployment_fkey
  FOREIGN KEY (organization_id, application_id, deployment_id)
  REFERENCES deployments(organization_id, application_id, id)
  ON DELETE CASCADE ON UPDATE RESTRICT;
-- One at a time for each volume of an application, as for a database.
CREATE UNIQUE INDEX restores_application_underway_key ON restores(application_id, volume_name)
  WHERE ended_at IS NULL;
CREATE INDEX restores_application_id_ordinal_idx ON restores(application_id, ordinal DESC);
CREATE INDEX restores_deployment_id_idx ON restores(deployment_id);

-- The deployment that starts an application on its restored data.
ALTER TABLE deployments DROP CONSTRAINT deployments_trigger_check;
ALTER TABLE deployments ADD CONSTRAINT deployments_trigger_check
  CHECK (trigger IN ('manual', 'webhook', 'rollback', 'rotation', 'restore'));
