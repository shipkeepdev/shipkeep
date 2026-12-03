-- A removed node keeps its WireGuard address until every server of its organization has applied a
-- peer set without it (ADR 0033, #604). This is the version of the first set sent without it: its
-- address is released once every server says it holds that version or a later one.
ALTER TABLE nodes ADD COLUMN wireguard_dropped_version bigint;
ALTER TABLE nodes ADD CONSTRAINT nodes_wireguard_dropped_version_check
  CHECK (wireguard_dropped_version IS NULL OR (wireguard_dropped_version > 0 AND status = 'removed'));
