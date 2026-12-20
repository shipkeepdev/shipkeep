-- MongoDB beside the other engines (ADR 0038, section 2, M5.1j). Its administrator's password is drawn in
-- its container and stays on its volume: there is none to keep here.
ALTER TABLE databases DROP CONSTRAINT databases_engine_check;
ALTER TABLE databases ADD CONSTRAINT databases_engine_check
  CHECK (engine IN ('postgresql', 'mysql', 'mariadb', 'redis', 'mongodb'));
ALTER TABLE backups DROP CONSTRAINT backups_engine_check;
ALTER TABLE backups ADD CONSTRAINT backups_engine_check
  CHECK (engine IN ('postgresql', 'mysql', 'mariadb', 'redis', 'mongodb'));
