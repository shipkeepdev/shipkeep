-- The schedule of a database's backups (ADR 0038, section 6, M5.2e): when, in UTC, and how many to
-- keep. One for each database at most. It goes with its database; its backups stay.
CREATE TABLE backup_schedules (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE RESTRICT,
  project_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  database_id uuid NOT NULL,
  -- Five fields, checked by the code before it is stored.
  cron varchar(128) NOT NULL CHECK (cron ~ '^[0-9A-Z*,/-]+( [0-9A-Z*,/-]+){4}$'),
  -- Successful backups of this schedule, the latest ones.
  keep integer NOT NULL CHECK (keep BETWEEN 1 AND 365),
  -- When its last due time was dealt with, by a backup or by skipping it.
  last_run_at timestamptz(6),
  -- Why the last one was skipped; both null once one is not.
  skipped_at timestamptz(6),
  skip_reason varchar(32) CHECK (skip_reason ~ '^[a-z_]+$'),
  created_at timestamptz(6) NOT NULL,
  -- When its time or its count was last chosen.
  set_at timestamptz(6) NOT NULL,
  CONSTRAINT backup_schedules_skipped_check CHECK ((skipped_at IS NULL) = (skip_reason IS NULL)),
  CONSTRAINT backup_schedules_database_id_key UNIQUE (database_id),
  -- Target of the composite foreign key below.
  CONSTRAINT backup_schedules_organization_id_id_key UNIQUE (organization_id, id),
  CONSTRAINT backup_schedules_database_fkey FOREIGN KEY (organization_id, environment_id, database_id)
    REFERENCES databases(organization_id, environment_id, id) ON DELETE CASCADE ON UPDATE RESTRICT
);
ALTER TABLE backup_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE backup_schedules FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON backup_schedules
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);
CREATE POLICY shipkeep_purge ON backup_schedules TO CURRENT_USER
  USING (pg_catalog.current_setting('shipkeep.purging', true) = 'on')
  WITH CHECK (pg_catalog.current_setting('shipkeep.purging', true) = 'on');

-- Whether a schedule asked for a backup, rather than a person, and which: null once that schedule is
-- removed, so that no other one ever counts it.
ALTER TABLE backups ADD COLUMN scheduled boolean NOT NULL DEFAULT false;
ALTER TABLE backups ADD COLUMN schedule_id uuid;
ALTER TABLE backups ADD CONSTRAINT backups_scheduled_check
  CHECK (scheduled OR schedule_id IS NULL);
ALTER TABLE backups ADD CONSTRAINT backups_schedule_fkey
  FOREIGN KEY (organization_id, schedule_id) REFERENCES backup_schedules(organization_id, id)
  ON DELETE SET NULL (schedule_id) ON UPDATE RESTRICT;
CREATE INDEX backups_schedule_id_idx ON backups(schedule_id) WHERE schedule_id IS NOT NULL;
