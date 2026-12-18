-- Deleting an organization (ADR 0037, section 8, #255).
--
-- A deletion request leaves the organization `deleting` until `purge_at`, seven days later; its
-- owners may cancel it until then. After, the purge removes what it left outside PostgreSQL, as
-- durable external operations (ADR 0036): its registry tags, its metric series, its log lines.
-- Then the purge function, the one path that changes audit rows, deletes every row of it, its
-- audit log included, and leaves a system event `organization.purged`.

ALTER TABLE organizations ADD COLUMN deletion_requested_at timestamptz(6);
ALTER TABLE organizations ADD COLUMN purge_at timestamptz(6);
ALTER TABLE organizations ADD CONSTRAINT organizations_deleting
  CHECK ((purge_at IS NULL) = (deletion_requested_at IS NULL)
    AND (purge_at IS NULL OR purge_at >= deletion_requested_at));
CREATE INDEX organizations_purge_at_idx ON organizations(purge_at) WHERE purge_at IS NOT NULL;

-- The purge's steps outside PostgreSQL, in this order; each one is idempotent.
ALTER TABLE external_operations DROP CONSTRAINT external_operations_kind_check;
ALTER TABLE external_operations ADD CONSTRAINT external_operations_kind_check
  CHECK (kind IN ('registry_tag_deletion', 'repository_config_change',
    'organization_registry_purge', 'organization_metrics_purge', 'organization_logs_purge'));

-- An account that alone owns an organization being deleted waits for that organization's purge.
CREATE OR REPLACE FUNCTION shipkeep_organization_deleting(organization uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM public.organizations o
    WHERE o.id = organization AND o.purge_at IS NOT NULL)
$$;
REVOKE ALL ON FUNCTION shipkeep_organization_deleting(uuid) FROM PUBLIC;

-- Purges one organization whose purge is due. Runs as the purge function's owner, from
-- `shipkeep_purge` only, with the purge setting on. Returns what it did, or why it waits: a server
-- still enrolled, or a step outside PostgreSQL not completed since the deletion was asked.
CREATE FUNCTION shipkeep_purge_organization(subject uuid) RETURNS jsonb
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

-- The one path that changes audit rows, now for organizations too.
CREATE OR REPLACE FUNCTION shipkeep_purge(kind text, subject uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  previous_organization text := coalesce(pg_catalog.current_setting('app.org_id', true), '');
  previous_account text := coalesce(pg_catalog.current_setting('app.user_id', true), '');
  result jsonb;
BEGIN
  IF subject IS NULL THEN
    RAISE EXCEPTION 'purge_not_due' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM pg_catalog.set_config('shipkeep.purging', 'on', true);
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  IF kind = 'account' THEN
    result := public.shipkeep_purge_account(subject);
  ELSIF kind = 'organization' THEN
    result := public.shipkeep_purge_organization(subject);
  ELSE
    RAISE EXCEPTION 'purge_not_due' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM pg_catalog.set_config('shipkeep.purging', 'off', true);
  PERFORM pg_catalog.set_config('app.org_id', previous_organization, true);
  PERFORM pg_catalog.set_config('app.user_id', previous_account, true);
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION shipkeep_purge(text, uuid) FROM PUBLIC;

-- The organizations whose purge is due, for the purge's runs: organizations are under row
-- security, and no tenant context can list them. Their ids and when their deletion was asked
-- only, oldest due first.
CREATE FUNCTION shipkeep_due_organizations(due timestamptz, most integer)
RETURNS TABLE (id uuid, deletion_requested_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_catalog.set_config('shipkeep.purging', 'on', true);
  RETURN QUERY SELECT o.id, o.deletion_requested_at FROM public.organizations o
    WHERE o.purge_at IS NOT NULL AND o.purge_at <= due
    ORDER BY o.purge_at, o.id LIMIT greatest(0, least(most, 1000));
  PERFORM pg_catalog.set_config('shipkeep.purging', 'off', true);
END $$;
REVOKE ALL ON FUNCTION shipkeep_due_organizations(timestamptz, integer) FROM PUBLIC;
