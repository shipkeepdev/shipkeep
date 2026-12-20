-- MySQL and MariaDB beside PostgreSQL (ADR 0038, section 2, M5.1h). A row can name only an engine this
-- release runs, with its logins, its dumps and its restores.
ALTER TABLE databases DROP CONSTRAINT databases_engine_check;
ALTER TABLE databases ADD CONSTRAINT databases_engine_check
  CHECK (engine IN ('postgresql', 'mysql', 'mariadb'));
ALTER TABLE backups DROP CONSTRAINT backups_engine_check;
ALTER TABLE backups ADD CONSTRAINT backups_engine_check
  CHECK (engine IN ('postgresql', 'mysql', 'mariadb'));
