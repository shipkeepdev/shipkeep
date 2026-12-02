-- Endpoint discovery (ADR 0033): where a server with a declared public address last heard this
-- node from, as `ip:port`. The other servers reach a node behind a NAT there.
ALTER TABLE nodes ADD COLUMN wireguard_seen_endpoint varchar(64);
ALTER TABLE nodes ADD COLUMN wireguard_seen_at timestamptz(6);
