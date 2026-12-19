-- Volumes (ADR 0038, section 1, #732): the data of an application, on one server. A release finds
-- its volumes again by name, and runs where they are. Nothing writes here yet (M5.0c does).
--
-- A volume outlives what uses it: removing it from the configuration, or deleting its application,
-- detaches it, and only its own confirmed deletion (ADR 0038, section 8) removes the data. So no
-- deletion of anything else takes a row here with it: an environment or a server that still holds a
-- volume is not deleted, and an application goes only once its volumes are detached. The one
-- exception is the purge of a deleted organization, below.

-- The composite key volumes refers to, so that a volume is always in its application's environment:
-- permissions on the volume are read there. It serves what the index on its first columns did.
ALTER TABLE applications ADD CONSTRAINT applications_organization_id_environment_id_id_key
  UNIQUE (organization_id, environment_id, id);
DROP INDEX applications_organization_id_environment_id_idx;

CREATE TABLE volumes (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  environment_id uuid NOT NULL,
  -- Null once the application is deleted.
  application_id uuid,
  -- The server that stores it, chosen once: moving the data makes another volume.
  node_id uuid NOT NULL,
  -- `volumes[].name`. Longer than the configuration allows, for the date a restore in place adds to
  -- the name of the volume it replaces (ADR 0038, section 7).
  name varchar(63) NOT NULL CHECK (name ~ '^[a-z][a-z0-9-]{1,61}[a-z0-9]$'),
  -- Its name in Docker, as the agent accepts it (SPEC 3.3).
  docker_name varchar(63) NOT NULL CHECK (docker_name ~ '^sk-[a-z0-9-]{1,60}$'),
  -- The size it is declared with, which placement reserves; nothing in Docker enforces it.
  size_bytes bigint NOT NULL CHECK (size_bytes > 0),
  -- Since when nothing mounts it; null while its application's configuration names it.
  detached_at timestamptz(6),
  created_at timestamptz(6) NOT NULL,
  updated_at timestamptz(6) NOT NULL,
  -- A volume without an application is detached: a deletion that forgot to say so is refused.
  CONSTRAINT volumes_detached_check CHECK (application_id IS NOT NULL OR detached_at IS NOT NULL),
  CONSTRAINT volumes_environment_fkey FOREIGN KEY (organization_id, project_id, environment_id)
    REFERENCES environments(organization_id, project_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT volumes_application_fkey FOREIGN KEY (organization_id, environment_id, application_id)
    REFERENCES applications(organization_id, environment_id, id)
    ON DELETE SET NULL (application_id) ON UPDATE RESTRICT,
  CONSTRAINT volumes_node_fkey FOREIGN KEY (organization_id, node_id)
    REFERENCES nodes(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  -- One volume of a name per application, detached ones included: the one a release mounts is
  -- never ambiguous, and an entry that comes back finds its data again.
  CONSTRAINT volumes_application_id_name_key UNIQUE (application_id, name),
  CONSTRAINT volumes_node_id_docker_name_key UNIQUE (node_id, docker_name)
);
CREATE INDEX volumes_organization_id_environment_id_idx ON volumes(organization_id, environment_id);

ALTER TABLE volumes ENABLE ROW LEVEL SECURITY;
ALTER TABLE volumes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON volumes
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);
-- The purge function's policy (ADR 0037, section 8): the migration role alone, while it purges.
CREATE POLICY shipkeep_purge ON volumes TO CURRENT_USER
  USING (pg_catalog.current_setting('shipkeep.purging', true) = 'on')
  WITH CHECK (pg_catalog.current_setting('shipkeep.purging', true) = 'on');

-- An organization's purge, as 20261218210000_organization_deletion defined it, now deletes its
-- volumes too, before the environments and servers they hold back. Their data stays on the
-- customer's own servers, which were removed from Shipkeep first.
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
