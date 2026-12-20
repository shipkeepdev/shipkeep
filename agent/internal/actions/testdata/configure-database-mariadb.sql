===== a new login
----- 1
SET SESSION sql_log_off = 1, sql_mode = 'STRICT_ALL_TABLES', group_concat_max_len = 1048576, lock_wait_timeout = 10;
SET @state = (SELECT CASE WHEN @@skip_networking OR @@port = 0 THEN 'starting' WHEN EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'app') THEN 'present' ELSE 'missing' END);
SELECT @state;
SET @step = IF(@state = 'present', 'DO 0', 'stop');
PREPARE step FROM @step;
SET @passwords = (SELECT Priv FROM mysql.global_priv WHERE user = 'app' AND host = '%');
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM mysql.global_priv WHERE user = 'app' AND host = '%') THEN 'absent'
  WHEN NOT EXISTS (SELECT 1 FROM mysql.global_priv WHERE user = 'app' AND host = '%' AND COALESCE(JSON_VALUE(Priv, '$.is_role'), '0') <> '1' AND COALESCE(JSON_VALUE(Priv, '$.account_locked'), '0') <> '1') THEN 'closed'
  WHEN @passwords = '<hash of first> <hash of first>' THEN 'same'
  WHEN LOCATE('<hash of first>', @passwords) OR LOCATE('<hash of first>', @passwords) THEN 'known'
  ELSE 'unknown' END;
SELECT IF(EXISTS (SELECT 1 FROM information_schema.user_privileges WHERE grantee = '\'app\'@\'%\'' AND (privilege_type <> 'USAGE' OR is_grantable = 'YES')), 'powers', 'plain');
SELECT 'done';
----- 2
SET SESSION sql_log_off = 1, sql_mode = 'STRICT_ALL_TABLES', group_concat_max_len = 1048576, lock_wait_timeout = 10;
CREATE USER IF NOT EXISTS 'app'@'%' ACCOUNT LOCK;
ALTER USER 'app'@'%' IDENTIFIED VIA mysql_native_password USING '<hash of first>';
ALTER USER 'app'@'%' REQUIRE NONE WITH MAX_QUERIES_PER_HOUR 0 MAX_UPDATES_PER_HOUR 0 MAX_CONNECTIONS_PER_HOUR 0 MAX_USER_CONNECTIONS 0 PASSWORD EXPIRE NEVER;
GRANT ALL PRIVILEGES ON `app`.* TO 'app'@'%';
SET @others = (SELECT GROUP_CONCAT(QUOTE(user), '@', QUOTE(host)) FROM mysql.global_priv WHERE COALESCE(JSON_VALUE(Priv, '$.is_role'), '0') <> '1' AND COALESCE(JSON_VALUE(Priv, '$.account_locked'), '0') <> '1' AND NOT (user = 'app' AND host = '%') AND NOT (user IN ('root', 'shipkeep_dump') AND host = 'localhost'));
SET @step = IF(@others IS NULL, 'DO 0', CONCAT('ALTER USER ', @others, ' ACCOUNT LOCK'));
PREPARE step FROM @step;
EXECUTE step;
SELECT IF(@others IS NULL, 'none', 'closed');
SELECT 'done';
----- 3
SET SESSION sql_log_off = 1, sql_mode = 'STRICT_ALL_TABLES', group_concat_max_len = 1048576, lock_wait_timeout = 10;
SHOW PROCESSLIST;
SELECT 'done';
----- 4
-- as in a new login, 3
----- 5
SET SESSION sql_log_off = 1, sql_mode = 'STRICT_ALL_TABLES', group_concat_max_len = 1048576, lock_wait_timeout = 10;
ALTER USER 'app'@'%' ACCOUNT UNLOCK;
SELECT 'open';
SELECT 'done';
===== a rotation starts
----- 1
SET SESSION sql_log_off = 1, sql_mode = 'STRICT_ALL_TABLES', group_concat_max_len = 1048576, lock_wait_timeout = 10;
SET @state = (SELECT CASE WHEN @@skip_networking OR @@port = 0 THEN 'starting' WHEN EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'app') THEN 'present' ELSE 'missing' END);
SELECT @state;
SET @step = IF(@state = 'present', 'DO 0', 'stop');
PREPARE step FROM @step;
SET @passwords = (SELECT Priv FROM mysql.global_priv WHERE user = 'app' AND host = '%');
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM mysql.global_priv WHERE user = 'app' AND host = '%') THEN 'absent'
  WHEN NOT EXISTS (SELECT 1 FROM mysql.global_priv WHERE user = 'app' AND host = '%' AND COALESCE(JSON_VALUE(Priv, '$.is_role'), '0') <> '1' AND COALESCE(JSON_VALUE(Priv, '$.account_locked'), '0') <> '1') THEN 'closed'
  WHEN @passwords = '<hash of second> <hash of first>' THEN 'same'
  WHEN LOCATE('<hash of second>', @passwords) OR LOCATE('<hash of first>', @passwords) THEN 'known'
  ELSE 'unknown' END;
SELECT IF(EXISTS (SELECT 1 FROM information_schema.user_privileges WHERE grantee = '\'app\'@\'%\'' AND (privilege_type <> 'USAGE' OR is_grantable = 'YES')), 'powers', 'plain');
SELECT 'done';
----- 2
SET SESSION sql_log_off = 1, sql_mode = 'STRICT_ALL_TABLES', group_concat_max_len = 1048576, lock_wait_timeout = 10;
CREATE USER IF NOT EXISTS 'app'@'%' ACCOUNT LOCK;
ALTER USER 'app'@'%' IDENTIFIED VIA mysql_native_password USING '<hash of second>' OR mysql_native_password USING '<hash of first>';
ALTER USER 'app'@'%' REQUIRE NONE WITH MAX_QUERIES_PER_HOUR 0 MAX_UPDATES_PER_HOUR 0 MAX_CONNECTIONS_PER_HOUR 0 MAX_USER_CONNECTIONS 0 PASSWORD EXPIRE NEVER;
GRANT ALL PRIVILEGES ON `app`.* TO 'app'@'%';
SET @others = (SELECT GROUP_CONCAT(QUOTE(user), '@', QUOTE(host)) FROM mysql.global_priv WHERE COALESCE(JSON_VALUE(Priv, '$.is_role'), '0') <> '1' AND COALESCE(JSON_VALUE(Priv, '$.account_locked'), '0') <> '1' AND NOT (user = 'app' AND host = '%') AND NOT (user IN ('root', 'shipkeep_dump') AND host = 'localhost'));
SET @step = IF(@others IS NULL, 'DO 0', CONCAT('ALTER USER ', @others, ' ACCOUNT LOCK'));
PREPARE step FROM @step;
EXECUTE step;
SELECT IF(@others IS NULL, 'none', 'closed');
SELECT 'done';
----- 3
-- as in a new login, 3
----- 4
-- as in a new login, 5
===== the same rotation again
----- 1
-- as in a rotation starts, 1
----- 2
-- as in a rotation starts, 2
----- 3
-- as in a new login, 3
----- 4
-- as in a new login, 5
===== a rotation ends
----- 1
SET SESSION sql_log_off = 1, sql_mode = 'STRICT_ALL_TABLES', group_concat_max_len = 1048576, lock_wait_timeout = 10;
SET @state = (SELECT CASE WHEN @@skip_networking OR @@port = 0 THEN 'starting' WHEN EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'app') THEN 'present' ELSE 'missing' END);
SELECT @state;
SET @step = IF(@state = 'present', 'DO 0', 'stop');
PREPARE step FROM @step;
SET @passwords = (SELECT Priv FROM mysql.global_priv WHERE user = 'app' AND host = '%');
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM mysql.global_priv WHERE user = 'app' AND host = '%') THEN 'absent'
  WHEN NOT EXISTS (SELECT 1 FROM mysql.global_priv WHERE user = 'app' AND host = '%' AND COALESCE(JSON_VALUE(Priv, '$.is_role'), '0') <> '1' AND COALESCE(JSON_VALUE(Priv, '$.account_locked'), '0') <> '1') THEN 'closed'
  WHEN @passwords = '<hash of second> <hash of second>' THEN 'same'
  WHEN LOCATE('<hash of second>', @passwords) OR LOCATE('<hash of second>', @passwords) THEN 'known'
  ELSE 'unknown' END;
SELECT IF(EXISTS (SELECT 1 FROM information_schema.user_privileges WHERE grantee = '\'app\'@\'%\'' AND (privilege_type <> 'USAGE' OR is_grantable = 'YES')), 'powers', 'plain');
SELECT 'done';
----- 2
SET SESSION sql_log_off = 1, sql_mode = 'STRICT_ALL_TABLES', group_concat_max_len = 1048576, lock_wait_timeout = 10;
CREATE USER IF NOT EXISTS 'app'@'%' ACCOUNT LOCK;
ALTER USER 'app'@'%' IDENTIFIED VIA mysql_native_password USING '<hash of second>';
ALTER USER 'app'@'%' REQUIRE NONE WITH MAX_QUERIES_PER_HOUR 0 MAX_UPDATES_PER_HOUR 0 MAX_CONNECTIONS_PER_HOUR 0 MAX_USER_CONNECTIONS 0 PASSWORD EXPIRE NEVER;
GRANT ALL PRIVILEGES ON `app`.* TO 'app'@'%';
SET @others = (SELECT GROUP_CONCAT(QUOTE(user), '@', QUOTE(host)) FROM mysql.global_priv WHERE COALESCE(JSON_VALUE(Priv, '$.is_role'), '0') <> '1' AND COALESCE(JSON_VALUE(Priv, '$.account_locked'), '0') <> '1' AND NOT (user = 'app' AND host = '%') AND NOT (user IN ('root', 'shipkeep_dump') AND host = 'localhost'));
SET @step = IF(@others IS NULL, 'DO 0', CONCAT('ALTER USER ', @others, ' ACCOUNT LOCK'));
PREPARE step FROM @step;
EXECUTE step;
SELECT IF(@others IS NULL, 'none', 'closed');
SELECT 'done';
----- 3
-- as in a new login, 3
----- 4
-- as in a new login, 5
===== a password leaked, and the login has the server's privileges
----- 1
-- as in a rotation ends, 1
----- 2
SET SESSION sql_log_off = 1, sql_mode = 'STRICT_ALL_TABLES', group_concat_max_len = 1048576, lock_wait_timeout = 10;
CREATE USER IF NOT EXISTS 'app'@'%' ACCOUNT LOCK;
ALTER USER 'app'@'%' ACCOUNT LOCK;
ALTER USER 'app'@'%' IDENTIFIED VIA mysql_native_password USING '<hash of second>';
ALTER USER 'app'@'%' REQUIRE NONE WITH MAX_QUERIES_PER_HOUR 0 MAX_UPDATES_PER_HOUR 0 MAX_CONNECTIONS_PER_HOUR 0 MAX_USER_CONNECTIONS 0 PASSWORD EXPIRE NEVER;
REVOKE ALL PRIVILEGES ON *.* FROM 'app'@'%';
REVOKE GRANT OPTION ON *.* FROM 'app'@'%';
GRANT ALL PRIVILEGES ON `app`.* TO 'app'@'%';
SET @others = (SELECT GROUP_CONCAT(QUOTE(user), '@', QUOTE(host)) FROM mysql.global_priv WHERE COALESCE(JSON_VALUE(Priv, '$.is_role'), '0') <> '1' AND COALESCE(JSON_VALUE(Priv, '$.account_locked'), '0') <> '1' AND NOT (user = 'app' AND host = '%') AND NOT (user IN ('root', 'shipkeep_dump') AND host = 'localhost'));
SET @step = IF(@others IS NULL, 'DO 0', CONCAT('ALTER USER ', @others, ' ACCOUNT LOCK'));
PREPARE step FROM @step;
EXECUTE step;
SELECT IF(@others IS NULL, 'none', 'closed');
SELECT 'done';
----- 3
-- as in a new login, 3
----- 4
KILL CONNECTION 17;
KILL CONNECTION 4294967301;
----- 5
-- as in a new login, 3
----- 6
KILL CONNECTION 17;
----- 7
-- as in a new login, 3
----- 8
-- as in a new login, 3
----- 9
-- as in a new login, 5
===== a run that was cut short
----- 1
-- as in a rotation ends, 1
----- 2
SET SESSION sql_log_off = 1, sql_mode = 'STRICT_ALL_TABLES', group_concat_max_len = 1048576, lock_wait_timeout = 10;
CREATE USER IF NOT EXISTS 'app'@'%' ACCOUNT LOCK;
ALTER USER 'app'@'%' ACCOUNT LOCK;
ALTER USER 'app'@'%' IDENTIFIED VIA mysql_native_password USING '<hash of second>';
ALTER USER 'app'@'%' REQUIRE NONE WITH MAX_QUERIES_PER_HOUR 0 MAX_UPDATES_PER_HOUR 0 MAX_CONNECTIONS_PER_HOUR 0 MAX_USER_CONNECTIONS 0 PASSWORD EXPIRE NEVER;
GRANT ALL PRIVILEGES ON `app`.* TO 'app'@'%';
SET @others = (SELECT GROUP_CONCAT(QUOTE(user), '@', QUOTE(host)) FROM mysql.global_priv WHERE COALESCE(JSON_VALUE(Priv, '$.is_role'), '0') <> '1' AND COALESCE(JSON_VALUE(Priv, '$.account_locked'), '0') <> '1' AND NOT (user = 'app' AND host = '%') AND NOT (user IN ('root', 'shipkeep_dump') AND host = 'localhost'));
SET @step = IF(@others IS NULL, 'DO 0', CONCAT('ALTER USER ', @others, ' ACCOUNT LOCK'));
PREPARE step FROM @step;
EXECUTE step;
SELECT IF(@others IS NULL, 'none', 'closed');
SELECT 'done';
----- 3
-- as in a new login, 3
----- 4
-- as in a new login, 3
----- 5
-- as in a new login, 5
