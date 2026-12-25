-- A pairing that an order opened (ADR 0044) keeps the name the server was given with the order, and
-- the addresses its provider gave it: an IPv4 address, and an IPv6 network. The server that presents
-- itself from one of them is accepted without a code.
ALTER TABLE server_pairings
  ADD COLUMN ordered_name varchar(40),
  ADD COLUMN ordered_addresses varchar(49)[] NOT NULL DEFAULT '{}',
  ADD CONSTRAINT server_pairings_ordered_check
    CHECK (ordered_name IS NOT NULL OR cardinality(ordered_addresses) = 0),
  ADD CONSTRAINT server_pairings_ordered_addresses_check
    CHECK (cardinality(ordered_addresses) <= 2);
