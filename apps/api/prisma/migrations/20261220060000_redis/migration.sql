-- Redis beside the other engines (ADR 0038, section 2, M5.1i). It cannot keep a login to the inside of its
-- container, so its administrator has a password, drawn with the database and encrypted with its
-- environment's data key. The other engines have none to keep.
ALTER TABLE databases ADD COLUMN administrator_password_enc bytea;
ALTER TABLE databases DROP CONSTRAINT databases_engine_check;
ALTER TABLE databases ADD CONSTRAINT databases_engine_check
  CHECK (engine IN ('postgresql', 'mysql', 'mariadb', 'redis'));
ALTER TABLE databases ADD CONSTRAINT databases_administrator_check
  CHECK ((administrator_password_enc IS NOT NULL) = (engine IN ('redis')));
ALTER TABLE backups DROP CONSTRAINT backups_engine_check;
ALTER TABLE backups ADD CONSTRAINT backups_engine_check
  CHECK (engine IN ('postgresql', 'mysql', 'mariadb', 'redis'));
