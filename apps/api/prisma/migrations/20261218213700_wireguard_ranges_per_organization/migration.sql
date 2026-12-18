-- ADR 0037: with SHIPKEEP_WIREGUARD_RANGES=per-organization, an organization's range may repeat
-- another organization's. Rows given before stay unique, and so do those given in the default mode.

ALTER TABLE "wireguard_ranges" ADD COLUMN "per_organization" BOOLEAN NOT NULL DEFAULT false;

-- No two unique ranges share an address, whatever the pool was when they were given. A range given
-- per organization overlaps any other: its organization's servers peer only with each other.
ALTER TABLE "wireguard_ranges" DROP CONSTRAINT "wireguard_ranges_no_overlap";
ALTER TABLE "wireguard_ranges" ADD CONSTRAINT "wireguard_ranges_no_overlap" EXCLUDE USING gist ("network" inet_ops WITH &&) WHERE (NOT "per_organization");

-- A network no longer names one range: the organization does, which already held one at most.
ALTER TABLE "wireguard_ranges" DROP CONSTRAINT "wireguard_ranges_pkey";
DROP INDEX "wireguard_ranges_organization_id_key";
ALTER TABLE "wireguard_ranges" ADD CONSTRAINT "wireguard_ranges_pkey" PRIMARY KEY ("organization_id");
