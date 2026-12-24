-- What an accepted server does until its agent joins (ADR 0043): the step its installer is at, and
-- the join token it was given against its secret. A server that is refused keeps no token.
ALTER TABLE pairing_candidates
  ADD COLUMN step varchar(16) CHECK (step IN ('docker', 'caddy', 'builds', 'agent')),
  ADD COLUMN stopped boolean NOT NULL DEFAULT false,
  ADD COLUMN join_token_id uuid UNIQUE REFERENCES join_tokens(id)
    ON DELETE SET NULL ON UPDATE RESTRICT,
  ADD CONSTRAINT pairing_candidates_stopped_check CHECK (NOT stopped OR step IS NOT NULL),
  ADD CONSTRAINT pairing_candidates_join_token_check
    CHECK (join_token_id IS NULL OR state = 'confirmed');
