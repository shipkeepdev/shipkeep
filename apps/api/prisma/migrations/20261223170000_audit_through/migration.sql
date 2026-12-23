-- The program that said it sent the request of an API token (ADR 0040, section 7): the command line
-- or an assistant through its MCP server. The table keeps its row security and runtime grants.
ALTER TABLE audit_events ADD COLUMN through varchar(8);
ALTER TABLE audit_events ADD CONSTRAINT audit_events_through
  CHECK (through IS NULL OR (actor_kind = 'api_token' AND through IN ('cli', 'mcp')));
