-- The audit log opens on what people did (actor kinds user, api_token and operator), newest first:
-- an index by actor kind keeps that page from reading through the agents' and the system's events,
-- which are most of the log.
CREATE INDEX "audit_events_organization_id_actor_kind_id_idx" ON "audit_events"("organization_id", "actor_kind", "id");
