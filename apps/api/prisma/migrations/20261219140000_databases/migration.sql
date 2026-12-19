-- Managed databases (ADR 0038, section 2, #228): what a database is, the logins of its engine, and
-- the place of its volume and its container among the volumes and allocations. Nothing creates one
-- yet (M5.1d does).

-- A database of an environment: one container, one volume, on the server that holds the volume. It
-- goes by its own confirmed deletion only, so an environment that holds one is not deleted.
CREATE TABLE databases (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  -- As an application's: both are names on the environment's network.
  name varchar(40) NOT NULL CHECK (name ~ '^[a-z][a-z0-9-]{1,38}[a-z0-9]$'),
  -- An engine joins with its own pull request, like the catalogue's.
  engine varchar(16) NOT NULL CHECK (engine IN ('postgresql')),
  -- Chosen once: another major is another database, since the data's format changes.
  major varchar(8) NOT NULL CHECK (major ~ '^[0-9]{1,3}(\.[0-9]{1,3})?$'),
  -- The catalogue's image it runs, by digest: the catalogue's newer one is an update to apply.
  image varchar(512) NOT NULL CHECK (image ~ '@sha256:[0-9a-f]{64}$'),
  -- Its limits, which its allocation reserves, and its disk, which its volume is declared with.
  cpu_millis integer NOT NULL CHECK (cpu_millis > 0),
  memory_bytes bigint NOT NULL CHECK (memory_bytes > 0),
  disk_bytes bigint NOT NULL CHECK (disk_bytes > 0),
  created_at timestamptz(6) NOT NULL,
  updated_at timestamptz(6) NOT NULL,
  CONSTRAINT databases_environment_fkey FOREIGN KEY (organization_id, project_id, environment_id)
    REFERENCES environments(organization_id, project_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT databases_environment_id_name_key UNIQUE (environment_id, name),
  -- Targets of the composite foreign keys below.
  CONSTRAINT databases_organization_id_id_key UNIQUE (organization_id, id),
  CONSTRAINT databases_organization_id_environment_id_id_key
    UNIQUE (organization_id, environment_id, id)
);
ALTER TABLE databases ENABLE ROW LEVEL SECURITY;
ALTER TABLE databases FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON databases
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);
CREATE POLICY shipkeep_purge ON databases TO CURRENT_USER
  USING (pg_catalog.current_setting('shipkeep.purging', true) = 'on')
  WITH CHECK (pg_catalog.current_setting('shipkeep.purging', true) = 'on');

-- The logins its engine has for applications (ADR 0038, section 4): one in use, and during a
-- rotation those it replaced, which the engine accepts until they are removed. A password is
-- encrypted through EnvelopeService and never changes in place: another one is another row.
CREATE TABLE database_logins (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  database_id uuid NOT NULL,
  -- As the agent takes it (ConfigureDatabase).
  name varchar(31) NOT NULL CHECK (name ~ '^[a-z][a-z0-9_]{0,30}$'),
  password_enc bytea NOT NULL,
  created_at timestamptz(6) NOT NULL,
  -- Since when a rotation replaced it.
  retired_at timestamptz(6),
  CONSTRAINT database_logins_database_fkey FOREIGN KEY (organization_id, database_id)
    REFERENCES databases(organization_id, id) ON DELETE CASCADE ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX database_logins_current_key ON database_logins(database_id)
  WHERE retired_at IS NULL;
CREATE INDEX database_logins_database_id_idx ON database_logins(database_id);
ALTER TABLE database_logins ENABLE ROW LEVEL SECURITY;
ALTER TABLE database_logins FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON database_logins
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);
CREATE POLICY shipkeep_purge ON database_logins TO CURRENT_USER
  USING (pg_catalog.current_setting('shipkeep.purging', true) = 'on')
  WITH CHECK (pg_catalog.current_setting('shipkeep.purging', true) = 'on');

-- An application and a database of one environment never share a name: both answer to it on the
-- environment's network. Each is refused under the other's name as it is under one of its own kind,
-- with a unique violation. The environment's row orders two that take a name at once: the second
-- waits for the first, then sees it, or fails to serialize when its snapshot is older.
CREATE FUNCTION shipkeep_environment_name() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  taken boolean;
BEGIN
  UPDATE public.environments SET updated_at = updated_at WHERE id = NEW.environment_id;
  IF TG_TABLE_NAME = 'databases' THEN
    taken := EXISTS (SELECT 1 FROM public.applications a
      WHERE a.environment_id = NEW.environment_id AND a.name = NEW.name);
  ELSE
    taken := EXISTS (SELECT 1 FROM public.databases d
      WHERE d.environment_id = NEW.environment_id AND d.name = NEW.name);
  END IF;
  IF taken THEN
    RAISE EXCEPTION 'this name is taken in the environment'
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'environment_names_key',
        TABLE = TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION shipkeep_environment_name() FROM PUBLIC;
CREATE TRIGGER databases_environment_name BEFORE INSERT OR UPDATE OF name, environment_id
  ON databases FOR EACH ROW EXECUTE FUNCTION shipkeep_environment_name();
CREATE TRIGGER applications_environment_name BEFORE INSERT OR UPDATE OF name, environment_id
  ON applications FOR EACH ROW EXECUTE FUNCTION shipkeep_environment_name();

-- A volume belongs to an application or to a database of its environment, or to neither once that
-- owner is deleted: it is then detached. A database has one attached volume, and keeps beside it
-- those a restore prepares or replaces.
ALTER TABLE volumes ADD COLUMN database_id uuid;
ALTER TABLE volumes DROP CONSTRAINT volumes_detached_check;
ALTER TABLE volumes ADD CONSTRAINT volumes_detached_check
  CHECK (num_nonnulls(application_id, database_id) > 0 OR detached_at IS NOT NULL);
ALTER TABLE volumes ADD CONSTRAINT volumes_owner_check
  CHECK (num_nonnulls(application_id, database_id) <= 1);
ALTER TABLE volumes ADD CONSTRAINT volumes_database_fkey
  FOREIGN KEY (organization_id, environment_id, database_id)
  REFERENCES databases(organization_id, environment_id, id)
  ON DELETE SET NULL (database_id) ON UPDATE RESTRICT;
ALTER TABLE volumes ADD CONSTRAINT volumes_database_id_name_key UNIQUE (database_id, name);
CREATE UNIQUE INDEX volumes_database_attached_key ON volumes(database_id)
  WHERE detached_at IS NULL;

-- An allocation is a replica of a release, or the one container of a database: two on the same data
-- would corrupt it. Its reservation, address and state then follow the paths of a replica's.
ALTER TABLE allocations ALTER COLUMN application_id DROP NOT NULL;
ALTER TABLE allocations ALTER COLUMN release_id DROP NOT NULL;
ALTER TABLE allocations ADD COLUMN database_id uuid;
ALTER TABLE allocations ADD CONSTRAINT allocations_owner_check CHECK (
  CASE WHEN database_id IS NULL THEN application_id IS NOT NULL AND release_id IS NOT NULL
    ELSE application_id IS NULL AND release_id IS NULL AND replica = 0 END);
ALTER TABLE allocations ADD CONSTRAINT allocations_database_fkey
  FOREIGN KEY (organization_id, database_id) REFERENCES databases(organization_id, id)
  ON DELETE CASCADE ON UPDATE RESTRICT;
CREATE UNIQUE INDEX allocations_database_placed_key ON allocations(database_id)
  WHERE state = 'placed';

-- An organization's purge, as 20261219120000_volumes defined it, now deletes its databases too, with
-- their logins and allocations, before the environments they hold back.
CREATE OR REPLACE FUNCTION shipkeep_purge_organization(subject uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  organization record;
BEGIN
  SELECT o.id, o.purge_at, o.deletion_requested_at INTO organization
    FROM public.organizations o WHERE o.id = subject FOR UPDATE;
  IF NOT FOUND OR organization.purge_at IS NULL OR organization.purge_at > pg_catalog.now() THEN
    RAISE EXCEPTION 'purge_not_due' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM pg_catalog.set_config('app.org_id', subject::text, true);
  IF EXISTS (SELECT 1 FROM public.nodes n WHERE n.organization_id = subject AND n.status <> 'removed')
  THEN
    RETURN jsonb_build_object('purged', false, 'reason', 'organization_has_servers',
      'organizations', jsonb_build_array(subject));
  END IF;
  -- PostgreSQL last: its registry tags, series and log lines are gone first, each step completed
  -- since the deletion was asked. Nor does it drop an operation that has not ended (its log
  -- deletion still running in VictoriaLogs, or any other change outside PostgreSQL): it waits.
  IF (SELECT count(DISTINCT e.kind) FROM public.external_operations e
      WHERE e.organization_id = subject AND e.state = 'completed'
        AND e.created_at >= organization.deletion_requested_at
        AND e.kind IN ('organization_registry_purge', 'organization_metrics_purge',
          'organization_logs_purge')) < 3
    OR EXISTS (SELECT 1 FROM public.external_operations e
      WHERE e.organization_id = subject AND e.ended_at IS NULL) THEN
    RETURN jsonb_build_object('purged', false, 'reason', 'organization_external_pending',
      'organizations', jsonb_build_array(subject));
  END IF;
  DELETE FROM public.audit_events WHERE organization_id = subject;
  -- What restricts the organization's or a server's deletion goes first, then what cascades.
  DELETE FROM public.container_addresses WHERE organization_id = subject;
  DELETE FROM public.environment_subnets WHERE organization_id = subject;
  DELETE FROM public.volumes WHERE organization_id = subject;
  DELETE FROM public.databases WHERE organization_id = subject;
  DELETE FROM public.applications WHERE organization_id = subject;
  DELETE FROM public.allocations WHERE organization_id = subject;
  DELETE FROM public.nodes WHERE organization_id = subject;
  DELETE FROM public.join_tokens WHERE organization_id = subject;
  DELETE FROM public.agent_upgrades WHERE organization_id = subject;
  DELETE FROM public.memberships WHERE organization_id = subject;
  -- Everything else goes with it (ON DELETE CASCADE): projects, environments, secrets, role
  -- bindings, project tokens, registry credentials and grants, its GitHub App and its private
  -- key, confirmations, its ended external operations, its private network.
  DELETE FROM public.organizations WHERE id = subject;
  PERFORM pg_catalog.set_config('app.org_id', '', true);
  INSERT INTO public.audit_events (id, organization_id, actor_kind, actor_id, ip, action,
      target_type, target_id, metadata, created_at)
    VALUES (public.shipkeep_uuidv7(), NULL, 'system', NULL, NULL, 'organization.purged',
      'organization', subject::text, '{}'::jsonb, pg_catalog.clock_timestamp());
  RETURN jsonb_build_object('purged', true);
END $$;
REVOKE ALL ON FUNCTION shipkeep_purge_organization(uuid) FROM PUBLIC;
