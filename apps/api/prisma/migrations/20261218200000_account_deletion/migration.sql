-- Deleting and exporting an account (ADR 0037, section 8, #709).
--
-- A deletion request turns the account `deleting` until `purge_at`, seven days later. Until then
-- its owner may keep it; after, one function purges it: its rows go, and the audit events of the
-- organizations it acted in keep a random pseudonym per organization in its place. That function
-- is the only path that changes or deletes an audit row: the runtime role keeps SELECT and INSERT
-- on audit_events, nothing more (SPEC 4).

-- `suspended` belongs to the operator's suspension (ADR 0037, section 7, #707); listed here so
-- that either migration may run last.
ALTER TABLE users DROP CONSTRAINT users_status;
ALTER TABLE users ADD CONSTRAINT users_status
  CHECK (status IN ('pending', 'active', 'disabled', 'suspended', 'deleting'));
-- When a deleting account is purged; the operator's `--now` sets it to the time of the request.
ALTER TABLE users ADD COLUMN purge_at timestamptz(6);
-- The last export (ADR 0037: one an hour).
ALTER TABLE users ADD COLUMN exported_at timestamptz(6);
ALTER TABLE users ADD CONSTRAINT users_deleting CHECK ((status = 'deleting') = (purge_at IS NOT NULL));
CREATE INDEX users_purge_at_idx ON users(purge_at) WHERE purge_at IS NOT NULL;

-- Confirmations of account-level actions (`account.delete`) belong to no organization. Only the
-- control plane checks them; the agent never sees one. The account reads and spends its own in its
-- account scope (`app.user_id`), never in a tenant's.
ALTER TABLE confirmation_tokens ALTER COLUMN organization_id DROP NOT NULL;
ALTER TABLE confirmation_tokens ADD CONSTRAINT confirmation_tokens_scope
  CHECK ((organization_id IS NULL) = (action LIKE 'account.%'));
CREATE POLICY account_scope ON confirmation_tokens
  USING (
    organization_id IS NULL
    AND nullif(current_setting('app.org_id',true),'') IS NULL
    AND user_id = nullif(current_setting('app.user_id',true),'')::uuid
  )
  WITH CHECK (
    organization_id IS NULL
    AND nullif(current_setting('app.org_id',true),'') IS NULL
    AND user_id = nullif(current_setting('app.user_id',true),'')::uuid
  );

-- An account reads its own account events (no organization) for its export, in its account scope:
-- those it caused and those about it.
CREATE POLICY account_read ON audit_events FOR SELECT USING (
  organization_id IS NULL
  AND nullif(current_setting('app.org_id',true),'') IS NULL
  AND nullif(current_setting('app.user_id',true),'') IS NOT NULL
  AND (
    actor_id = current_setting('app.user_id',true)
    OR (target_type = 'user' AND target_id = current_setting('app.user_id',true))
  )
);

-- Row security is forced on the tables' owner too. While the purge function runs, and only then
-- (a transaction-local setting it alone turns on), it reads and changes every row of the tables
-- it purges. The policy names the migration role, which owns the tables and the function: the
-- runtime role, which holds no UPDATE or DELETE on audit_events, gains nothing. A migration that
-- adds a table under row security adds this policy to it (an integration test checks).
DO $$ DECLARE item record; BEGIN
  FOR item IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity LOOP
    EXECUTE format(
      'CREATE POLICY shipkeep_purge ON public.%I TO CURRENT_USER'
      ' USING (pg_catalog.current_setting(''shipkeep.purging'', true) = ''on'')'
      ' WITH CHECK (pg_catalog.current_setting(''shipkeep.purging'', true) = ''on'')',
      item.relname);
  END LOOP;
END $$;

-- A UUIDv7, as the application writes them, for the audit events the purge appends.
CREATE FUNCTION shipkeep_uuidv7() RETURNS uuid
LANGUAGE sql VOLATILE SET search_path = pg_catalog AS $$
  SELECT encode(
    set_bit(set_bit(
      overlay(uuid_send(gen_random_uuid()) PLACING
        substring(int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3)
        FROM 1 FOR 6),
      52, 1), 53, 1),
    'hex')::uuid
$$;

-- An audit payload without a deleted account: each string that holds one of its ids holds the
-- pseudonym instead; a string that holds its address, or is its display name, becomes null.
CREATE FUNCTION shipkeep_audit_scrub(
  value jsonb, ids text[], pseudonym text, email text, display_name text
) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $$
DECLARE
  text_value text;
  id text;
  result jsonb;
BEGIN
  CASE jsonb_typeof(value)
    WHEN 'object' THEN
      SELECT coalesce(jsonb_object_agg(e.key,
          public.shipkeep_audit_scrub(e.value, ids, pseudonym, email, display_name)), '{}'::jsonb)
        INTO result FROM jsonb_each(value) AS e;
      RETURN result;
    WHEN 'array' THEN
      SELECT coalesce(jsonb_agg(
          public.shipkeep_audit_scrub(a.item, ids, pseudonym, email, display_name)
          ORDER BY a.position), '[]'::jsonb)
        INTO result FROM jsonb_array_elements(value) WITH ORDINALITY AS a(item, position);
      RETURN result;
    WHEN 'string' THEN
      text_value := value #>> '{}';
      IF email IS NOT NULL AND strpos(lower(text_value), lower(email)) > 0 THEN
        RETURN 'null'::jsonb;
      END IF;
      IF display_name IS NOT NULL AND text_value = display_name THEN RETURN 'null'::jsonb; END IF;
      FOREACH id IN ARRAY ids LOOP
        text_value := replace(text_value, id, pseudonym);
      END LOOP;
      RETURN to_jsonb(text_value);
    ELSE
      RETURN value;
  END CASE;
END $$;

-- Whether an audit payload names a deleted account: one of its ids, or its address.
CREATE FUNCTION shipkeep_audit_mentions(value jsonb, ids text[], email text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT (email IS NOT NULL AND strpos(lower(value::text), lower(email)) > 0)
    OR EXISTS (SELECT 1 FROM unnest(ids) AS i(id) WHERE strpos(value::text, i.id) > 0)
$$;

-- Whether an organization is itself being deleted: never, until organizations can be (#255).
CREATE FUNCTION shipkeep_organization_deleting(organization uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$ SELECT false $$;

-- Purges one account whose purge is due (ADR 0037, section 8). Runs as the purge function's
-- owner, from `shipkeep_purge` only, with the purge setting on. Returns what it did, or why it
-- waits: an organization it alone owns (another owner left meanwhile), or one being deleted that
-- it alone owns, keeps it until that organization has another owner or is purged.
CREATE FUNCTION shipkeep_purge_account(subject uuid) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  account record;
  ids text[];
  organizations uuid[];
  waiting uuid[];
  organization uuid;
  pseudonym text;
  member record;
  removed integer := 0;
BEGIN
  SELECT u.id, u.email::text AS email, u.display_name, u.status, u.purge_at INTO account
    FROM public.users u WHERE u.id = subject FOR UPDATE;
  IF NOT FOUND OR account.status <> 'deleting' OR account.purge_at > pg_catalog.now() THEN
    RAISE EXCEPTION 'purge_not_due' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The account and its own API tokens: an audit event names one or the other as its actor.
  ids := ARRAY[subject::text] || coalesce(
    (SELECT array_agg(t.id::text ORDER BY t.id) FROM public.api_tokens t WHERE t.user_id = subject),
    ARRAY[]::text[]);

  -- Never leave an organization without an owner: the purge waits instead.
  SELECT array_agg(m.organization_id ORDER BY m.organization_id) INTO waiting
    FROM public.memberships m
    WHERE m.user_id = subject AND m.org_role = 'owner'
      AND NOT EXISTS (SELECT 1 FROM public.memberships o JOIN public.users u ON u.id = o.user_id
        WHERE o.organization_id = m.organization_id AND o.org_role = 'owner'
          AND o.user_id <> subject AND u.status <> 'deleting');
  IF waiting IS NOT NULL THEN
    RETURN jsonb_build_object('purged', false,
      'reason', CASE WHEN EXISTS (SELECT 1 FROM unnest(waiting) AS w(o)
          WHERE NOT public.shipkeep_organization_deleting(w.o))
        THEN 'account_sole_owner' ELSE 'organization_deleting' END,
      'organizations', to_jsonb(waiting));
  END IF;

  -- Every organization that holds a trace of it: its memberships, its audit events, and the
  -- columns that name who did something.
  SELECT array_agg(DISTINCT s.organization_id ORDER BY s.organization_id) INTO organizations FROM (
    SELECT m.organization_id FROM public.memberships m WHERE m.user_id = subject
    UNION SELECT e.organization_id FROM public.audit_events e
      WHERE e.organization_id IS NOT NULL AND (e.actor_id = ANY(ids) OR e.target_id = ANY(ids)
        OR public.shipkeep_audit_mentions(e.metadata, ids, account.email))
    UNION SELECT d.organization_id FROM public.deployments d WHERE d.actor_id = ANY(ids)
    UNION SELECT a.organization_id FROM public.applications a WHERE a.created_by = ANY(ids)
    UNION SELECT s.organization_id FROM public.secrets s WHERE s.updated_by = ANY(ids)
    UNION SELECT r.organization_id FROM public.registry_credentials r WHERE r.updated_by = ANY(ids)
    UNION SELECT j.organization_id FROM public.join_tokens j WHERE j.created_by = ANY(ids)
    UNION SELECT g.organization_id FROM public.github_apps g WHERE g.created_by = ANY(ids)
    UNION SELECT x.organization_id FROM public.agent_actions x WHERE x.requested_by = ANY(ids)
    UNION SELECT u.organization_id FROM public.agent_upgrades u WHERE u.requested_by = ANY(ids)
  ) AS s;

  FOREACH organization IN ARRAY coalesce(organizations, ARRAY[]::uuid[]) LOOP
    -- The membership trigger checks ownership in this organization's tenant context.
    PERFORM pg_catalog.set_config('app.org_id', organization::text, true);
    -- One pseudonym per organization: its history still shows that one deleted account did
    -- these things, linked neither to a person nor across organizations.
    pseudonym := gen_random_uuid()::text;
    FOR member IN SELECT m.id, m.org_role FROM public.memberships m
      WHERE m.organization_id = organization AND m.user_id = subject LOOP
      DELETE FROM public.memberships WHERE id = member.id;
      INSERT INTO public.audit_events (id, organization_id, actor_kind, actor_id, ip, action,
          target_type, target_id, metadata, created_at)
        VALUES (public.shipkeep_uuidv7(), organization, 'system', NULL, NULL, 'membership.removed',
          'membership', member.id::text,
          jsonb_build_object('userId', pseudonym, 'role', member.org_role,
            'reason', 'account_deleted', 'resourceBindingsRevoked', true),
          pg_catalog.clock_timestamp());
      removed := removed + 1;
    END LOOP;
    UPDATE public.audit_events e SET
        actor_id = CASE WHEN e.actor_id = ANY(ids) THEN pseudonym ELSE e.actor_id END,
        ip = CASE WHEN e.actor_id = ANY(ids) THEN NULL ELSE e.ip END,
        target_id = CASE WHEN e.target_id = ANY(ids) THEN pseudonym ELSE e.target_id END,
        metadata = public.shipkeep_audit_scrub(e.metadata, ids, pseudonym, account.email,
          account.display_name)
      WHERE e.organization_id = organization AND (e.actor_id = ANY(ids) OR e.target_id = ANY(ids)
        OR public.shipkeep_audit_mentions(e.metadata, ids, account.email));
    UPDATE public.deployments SET actor_id = pseudonym
      WHERE organization_id = organization AND actor_id = ANY(ids);
    UPDATE public.applications SET created_by = pseudonym
      WHERE organization_id = organization AND created_by = ANY(ids);
    UPDATE public.secrets SET updated_by = pseudonym
      WHERE organization_id = organization AND updated_by = ANY(ids);
    UPDATE public.registry_credentials SET updated_by = pseudonym
      WHERE organization_id = organization AND updated_by = ANY(ids);
    UPDATE public.join_tokens SET created_by = pseudonym
      WHERE organization_id = organization AND created_by = ANY(ids);
    UPDATE public.github_apps SET created_by = pseudonym
      WHERE organization_id = organization AND created_by = ANY(ids);
    UPDATE public.agent_actions SET requested_by = pseudonym
      WHERE organization_id = organization AND requested_by = ANY(ids);
    UPDATE public.agent_upgrades SET requested_by = pseudonym
      WHERE organization_id = organization AND requested_by = ANY(ids);
  END LOOP;
  PERFORM pg_catalog.set_config('app.org_id', '', true);

  -- Its account events go: those about it, and those it caused that are about no other account.
  DELETE FROM public.audit_events e WHERE e.organization_id IS NULL AND (
    (e.target_type = 'user' AND e.target_id = subject::text)
    OR (e.actor_id = ANY(ids) AND NOT (e.target_type = 'user' AND e.target_id <> subject::text)));
  -- Another account's events that name it keep a pseudonym of their own.
  pseudonym := gen_random_uuid()::text;
  UPDATE public.audit_events e SET
      actor_id = CASE WHEN e.actor_id = ANY(ids) THEN pseudonym ELSE e.actor_id END,
      ip = CASE WHEN e.actor_id = ANY(ids) THEN NULL ELSE e.ip END,
      target_id = CASE WHEN e.target_id = ANY(ids) THEN pseudonym ELSE e.target_id END,
      metadata = public.shipkeep_audit_scrub(e.metadata, ids, pseudonym, account.email,
        account.display_name)
    WHERE e.organization_id IS NULL AND (e.actor_id = ANY(ids) OR e.target_id = ANY(ids)
      OR public.shipkeep_audit_mentions(e.metadata, ids, account.email));
  -- Proof that the erasure happened, with no personal data: its former id and the time.
  INSERT INTO public.audit_events (id, organization_id, actor_kind, actor_id, ip, action,
      target_type, target_id, metadata, created_at)
    VALUES (public.shipkeep_uuidv7(), NULL, 'system', NULL, NULL, 'identity.account_deleted',
      'user', subject::text, '{}'::jsonb, pg_catalog.clock_timestamp());
  -- Its sessions, API tokens, second factor, recovery codes, links, confirmations and flows go
  -- with it (ON DELETE CASCADE), and so do its acceptances.
  DELETE FROM public.users WHERE id = subject;
  RETURN jsonb_build_object('purged', true, 'memberships', removed,
    'organizations', coalesce(array_length(organizations, 1), 0));
END $$;

-- The one path that changes audit rows (ADR 0037, section 8). The runtime role may call it, and it
-- purges only what is due: an account `deleting` whose `purge_at` has passed, or that the operator
-- asked to purge now (`--now` sets `purge_at` to the time of the request).
CREATE FUNCTION shipkeep_purge(kind text, subject uuid) RETURNS jsonb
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
  ELSE
    RAISE EXCEPTION 'purge_not_due' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM pg_catalog.set_config('shipkeep.purging', 'off', true);
  PERFORM pg_catalog.set_config('app.org_id', previous_organization, true);
  PERFORM pg_catalog.set_config('app.user_id', previous_account, true);
  RETURN result;
END $$;

-- The internal steps run as the owner, from the purge function only.
REVOKE ALL ON FUNCTION shipkeep_purge(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION shipkeep_purge_account(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION shipkeep_audit_scrub(jsonb, text[], text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION shipkeep_audit_mentions(jsonb, text[], text) FROM PUBLIC;
REVOKE ALL ON FUNCTION shipkeep_organization_deleting(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION shipkeep_uuidv7() FROM PUBLIC;
