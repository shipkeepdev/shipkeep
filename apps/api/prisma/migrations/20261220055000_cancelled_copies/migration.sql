-- When a copy was given up (ADR 0038, section 6): its server is told so until the action ends.
ALTER TABLE agent_actions ADD COLUMN cancel_requested_at timestamptz(6);
