-- Run transactionally, after migrations, with the dedicated Shipkeep database administrator.
-- This NOLOGIN group never owns tenant tables. Application logins inherit its limited grants.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='shipkeep_runtime') THEN
    CREATE ROLE shipkeep_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname='shipkeep_runtime' AND
    (r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls
      OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid)
      OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relowner=r.oid)
      OR EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname='public' AND n.nspowner=r.oid))) THEN
    RAISE EXCEPTION 'Unsafe existing Shipkeep runtime role.';
  END IF;
END $$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO shipkeep_runtime;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM shipkeep_runtime;
GRANT SELECT,INSERT,UPDATE,DELETE ON
  users,user_sessions,identity_tokens,identity_throttles,identity_replays,user_mfa,recovery_codes,api_tokens,
  organizations,memberships,projects,environments,role_bindings,
  nodes,node_certificates,join_tokens,secrets,domains,registry_credentials,github_app_flows,
  github_deliveries,github_installations TO shipkeep_runtime;
-- A pairing and the servers that presented themselves (ADR 0043) last an hour, then are deleted.
GRANT SELECT,INSERT,UPDATE,DELETE ON server_pairings,pairing_candidates TO shipkeep_runtime;
-- Single-use state only moves forward; rows are never deleted by the API.
GRANT SELECT,INSERT,UPDATE ON confirmation_tokens,agent_actions TO shipkeep_runtime;
-- An application is deleted by its own confirmed command (SPEC 3.6) or with its environment. Its
-- deployments, allocations and observations go by cascade only: the API never deletes them itself.
GRANT SELECT,INSERT,UPDATE,DELETE ON applications TO shipkeep_runtime;
GRANT SELECT,INSERT,UPDATE ON deployments,allocations,allocation_observations TO shipkeep_runtime;
-- A volume's row says where an application's data is (ADR 0038): recorded, detached and attached
-- again. It goes by its own confirmed command only, once its server removed the data.
GRANT SELECT,INSERT,UPDATE,DELETE ON volumes TO shipkeep_runtime;
-- A backup target is created, changed and deleted by its own commands (ADR 0038, section 6).
GRANT SELECT,INSERT,UPDATE,DELETE ON backup_targets TO shipkeep_runtime;
-- The key of a provider of servers is replaced by another, and forgotten when an owner asks (ADR 0044).
GRANT SELECT,INSERT,UPDATE,DELETE ON server_providers TO shipkeep_runtime;
-- An order moves from state to state. It says what was bought, and goes with its organization only.
GRANT SELECT,INSERT,UPDATE ON server_orders TO shipkeep_runtime;
-- A backup is recorded and moves from state to state. Deleting one comes with retention (M5.2e).
GRANT SELECT,INSERT,UPDATE ON backups TO shipkeep_runtime;
-- A database's schedule is set, changed and removed by its own commands.
GRANT SELECT,INSERT,UPDATE,DELETE ON backup_schedules TO shipkeep_runtime;
-- A restore is recorded and moves from state to state. It goes with what it restored, by cascade.
GRANT SELECT,INSERT,UPDATE ON restores TO shipkeep_runtime;
GRANT SELECT,INSERT,UPDATE ON restore_tests TO shipkeep_runtime;
-- A managed database (ADR 0038), deleted like a volume by its own confirmed command: the policy
-- databases_delete_confirmed keeps the others. A login's password is never rewritten: a rotation
-- adds a login, retires the previous one and deletes it once the engine refuses it. The policy
-- database_logins_delete_unused keeps the one in use.
GRANT SELECT,INSERT,UPDATE,DELETE ON databases TO shipkeep_runtime;
GRANT SELECT,INSERT,DELETE ON database_logins TO shipkeep_runtime;
GRANT UPDATE (given_from, retired_at) ON database_logins TO shipkeep_runtime;
-- A node's unknown certificate is refreshed in place, and goes once an administrator registers it.
GRANT SELECT,INSERT,UPDATE,DELETE ON node_readoptions TO shipkeep_runtime;
-- A node's unmatched containers are replaced as its reports change (#501), and go with the node.
GRANT SELECT,INSERT,UPDATE,DELETE ON unmatched_containers TO shipkeep_runtime;
-- The images a node was asked to pull (#217): one goes once the node removed it, or with the node.
GRANT SELECT,INSERT,UPDATE,DELETE ON node_images TO shipkeep_runtime;
-- Certificate readings are replaced in place and go with their domain or node by cascade.
GRANT SELECT,INSERT,UPDATE ON domain_certificates TO shipkeep_runtime;
GRANT SELECT,INSERT,UPDATE ON wireguard_meshes TO shipkeep_runtime;
-- Private addresses (ADR 0034) are given, marked released, and deleted once every server dropped
-- them, which gives them again.
GRANT SELECT,INSERT,UPDATE,DELETE ON environment_subnets,container_addresses TO shipkeep_runtime;
GRANT SELECT,INSERT,UPDATE ON private_networks TO shipkeep_runtime;
-- Durable external operations (ADR 0036): recorded, moved from state to state, and deleted 30 days
-- after they end.
GRANT SELECT,INSERT,UPDATE,DELETE ON external_operations TO shipkeep_runtime;
-- An organization's GitHub Apps and their encrypted secrets are never changed in place. Replacing or
-- removing one deletes them by a confirmed command of its own (ADR 0031, ADR 0042): the policy
-- github_apps_delete_confirmed keeps any other App.
GRANT SELECT,INSERT,DELETE ON github_apps TO shipkeep_runtime;
-- Agent rollouts only move forward and are kept as their history: never deleted by the API.
GRANT SELECT,INSERT,UPDATE ON agent_upgrades TO shipkeep_runtime;
-- Releases are immutable: the image digest is the only column ever written after insert (once).
GRANT SELECT,INSERT ON releases TO shipkeep_runtime;
GRANT UPDATE (image_digest) ON releases TO shipkeep_runtime;
-- Registry credentials are issued for an action and removed once expired (ADR 0030).
GRANT SELECT,INSERT,DELETE ON registry_grants TO shipkeep_runtime;
-- Append-only from the API: audit history, and wrapped key material that is never rewritten
-- (SPEC 9: rotation inserts new rows). Losing a DEK row would make its secrets unrecoverable.
GRANT SELECT,INSERT ON audit_events,data_encryption_keys,installation_keys TO shipkeep_runtime;
-- WireGuard ranges are given, never moved; an organization's goes with it (ADR 0033).
GRANT SELECT,INSERT ON wireguard_ranges TO shipkeep_runtime;
-- Legal acceptances are a record (ADR 0037, section 9): appended, never changed by the API. Those
-- of an account or an organization go with it, by cascade.
GRANT SELECT,INSERT ON legal_acceptances TO shipkeep_runtime;
-- Quota overrides and usage (ADR 0037): set, reset to the default and measured in place; they go
-- with their organization or account by cascade. Expired quota windows are removed.
GRANT SELECT,INSERT,UPDATE ON organization_quotas,organization_usage,account_limits TO shipkeep_runtime;
GRANT SELECT,INSERT,UPDATE,DELETE ON quota_windows TO shipkeep_runtime;
-- Purges (ADR 0037, section 8) go through one function, which changes audit rows on the runtime
-- role's behalf and only for an account or organization whose purge is due. The role itself keeps
-- no UPDATE or DELETE on audit_events.
GRANT EXECUTE ON FUNCTION shipkeep_purge(text, uuid) TO shipkeep_runtime;
-- Organizations are under row security: their due purges are listed by a function of their own,
-- which answers ids and request times only.
GRANT EXECUTE ON FUNCTION shipkeep_due_organizations(timestamptz, integer) TO shipkeep_runtime;
-- The backups the control plane's command line records (ADR 0037, section 8): a purge waits for a
-- backup that began after its request. A run's start answers its id; its success names it.
GRANT EXECUTE ON FUNCTION shipkeep_backup_started(), shipkeep_backup_succeeded(uuid) TO shipkeep_runtime;
-- Every deletion request reads its time through this function, which holds the lock that orders
-- it with a backup's start for the rest of its transaction.
GRANT EXECUTE ON FUNCTION shipkeep_deletion_requested_at() TO shipkeep_runtime;

-- pg-boss administers only its dedicated schema. Transfer existing queue objects explicitly;
-- never REASSIGN OWNED globally, which could transfer tenant tables to the runtime role.
CREATE SCHEMA IF NOT EXISTS shipkeep_jobs AUTHORIZATION shipkeep_runtime;
ALTER SCHEMA shipkeep_jobs OWNER TO shipkeep_runtime;
DO $$ DECLARE item record; BEGIN
  FOR item IN SELECT c.oid,c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='shipkeep_jobs' AND c.relkind IN ('r','p','S','v','m') LOOP
    EXECUTE format('ALTER %s %s OWNER TO shipkeep_runtime',
      CASE item.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW'
        WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END, item.oid::regclass);
  END LOOP;
  FOR item IN SELECT t.oid FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
    WHERE n.nspname='shipkeep_jobs' AND t.typtype IN ('e','d') LOOP
    EXECUTE format('ALTER TYPE %s OWNER TO shipkeep_runtime',item.oid::regtype);
  END LOOP;
  FOR item IN SELECT p.oid,p.prokind FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='shipkeep_jobs' AND p.prokind IN ('f','p') LOOP
    EXECUTE format('ALTER %s %s OWNER TO shipkeep_runtime',
      CASE item.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END,item.oid::regprocedure);
  END LOOP;
END $$;
