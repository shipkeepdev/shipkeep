-- What rotation_failure says in words, as a code and the applications concerned, for an interface
-- in another language than English (ADR 0038, section 4).
ALTER TABLE databases ADD COLUMN rotation_problem jsonb;
