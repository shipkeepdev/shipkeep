SELECT current_setting('listen_addresses') = '' AS starting \gset
\if :starting
\echo starting
\quit
\endif
SELECT NOT EXISTS (SELECT FROM pg_database WHERE datname = 'app') AS missing \gset
\if :missing
\echo missing
\quit
\endif
BEGIN;
SELECT count(pg_terminate_backend(pid)) AS ended FROM pg_stat_activity WHERE usename <> session_user AND (usename NOT IN ('app', 'app_2') OR pid IN (SELECT pid FROM pg_locks WHERE mode <> 'AccessShareLock' AND relation IN ('pg_authid'::regclass, 'pg_database'::regclass, 'pg_db_role_setting'::regclass))) \gset
LOCK TABLE pg_authid, pg_database, pg_db_role_setting IN SHARE ROW EXCLUSIVE MODE;
SELECT 'CREATE ROLE "app_owner"' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_owner') \gexec
ALTER ROLE "app_owner" NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD NULL;
SELECT 'CREATE ROLE "app"' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app') \gexec
ALTER ROLE "app" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT CONNECTION LIMIT -1 VALID UNTIL 'infinity' PASSWORD '<verifier>';
GRANT "app_owner" TO "app" WITH ADMIN FALSE, INHERIT TRUE, SET TRUE;
ALTER ROLE "app" SET role = 'app_owner';
SELECT 'CREATE ROLE "app_2"' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_2') \gexec
ALTER ROLE "app_2" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT CONNECTION LIMIT -1 VALID UNTIL 'infinity' PASSWORD '<verifier>';
GRANT "app_owner" TO "app_2" WITH ADMIN FALSE, INHERIT TRUE, SET TRUE;
ALTER ROLE "app_2" SET role = 'app_owner';
ALTER DATABASE "app" OWNER TO "app_owner";
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', datname) FROM pg_database WHERE datname <> 'app' \gexec
SELECT count(*) > 0 AS closing FROM pg_roles WHERE rolcanlogin AND rolname <> session_user AND rolname NOT IN ('app', 'app_2') \gset
SELECT format('ALTER ROLE %I NOLOGIN PASSWORD NULL', rolname) FROM pg_roles WHERE rolcanlogin AND rolname <> session_user AND rolname NOT IN ('app', 'app_2') \gexec
COMMIT;
\if :closing
SELECT count(pg_terminate_backend(pid, 5000)) AS ended FROM pg_stat_activity WHERE usename <> session_user AND usename NOT IN ('app', 'app_2') \gset
SELECT pg_sleep(1) AS waited \gset
SELECT count(pg_terminate_backend(pid, 5000)) AS ended FROM pg_stat_activity WHERE usename <> session_user AND usename NOT IN ('app', 'app_2') \gset
\endif
SELECT count(*) > 0 AS closed FROM pg_auth_members m JOIN pg_roles o ON o.oid = m.roleid JOIN pg_roles r ON r.oid = m.member WHERE o.rolname = 'app_owner' AND NOT r.rolcanlogin \gset
\if :closed
\connect "app"
BEGIN;
CREATE TEMPORARY VIEW closed AS SELECT r.oid, r.rolname FROM pg_auth_members m JOIN pg_roles o ON o.oid = m.roleid JOIN pg_roles r ON r.oid = m.member WHERE o.rolname = 'app_owner' AND NOT r.rolcanlogin;
SELECT format('REASSIGN OWNED BY %I TO %I', rolname, 'app_owner') FROM closed \gexec
SELECT format('DROP OWNED BY %I', rolname) FROM closed \gexec
SELECT format('DROP ROLE %I', rolname) FROM closed WHERE NOT EXISTS (SELECT FROM pg_shdepend WHERE refclassid = 'pg_authid'::regclass AND refobjid = closed.oid) \gexec
COMMIT;
\endif
\echo done
