-- The route of each replica's server, recorded when the replica is placed (ADR 0039, section 3): the
-- hostnames can depend on the server from here on, and a deployment that fails puts back exactly
-- what was there. The replicas already placed have the domains of their release. The table keeps
-- its tenant row security and runtime grants.
ALTER TABLE allocations ADD COLUMN route_hosts varchar(253)[] NOT NULL DEFAULT '{}';
ALTER TABLE allocations ADD COLUMN route_tls varchar(8) NOT NULL DEFAULT 'auto';
-- The owner of these tables may not be a superuser, and would then update no row in silence.
ALTER TABLE allocations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE releases NO FORCE ROW LEVEL SECURITY;
UPDATE allocations a
  SET route_hosts = ARRAY(SELECT jsonb_array_elements_text(r.config -> 'domains'))
  FROM releases r
  WHERE r.id = a.release_id AND a.state = 'placed'
    AND jsonb_typeof(r.config -> 'domains') = 'array';
ALTER TABLE allocations FORCE ROW LEVEL SECURITY;
ALTER TABLE releases FORCE ROW LEVEL SECURITY;
ALTER TABLE allocations ADD CONSTRAINT allocations_route_tls CHECK (route_tls IN ('auto', 'off'));
