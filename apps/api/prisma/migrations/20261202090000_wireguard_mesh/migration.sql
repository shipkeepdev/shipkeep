-- ADR 0033: the WireGuard mesh. An organization's /24 of the installation's pool, and each node's
-- address in it, with the public key of its interface.

-- Installation-wide, without row security: allocating a range reads every organization's.
CREATE TABLE "wireguard_ranges" (
    "network" INET NOT NULL,
    "organization_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wireguard_ranges_pkey" PRIMARY KEY ("network"),
    -- An IPv4 /24, written with its host part at zero.
    CONSTRAINT "wireguard_ranges_ipv4_24" CHECK (family("network") = 4 AND masklen("network") = 24 AND "network" = network("network")),
    -- No two organizations share an address, whatever the pool was when their range was given.
    CONSTRAINT "wireguard_ranges_no_overlap" EXCLUDE USING gist ("network" inet_ops WITH &&)
);

CREATE UNIQUE INDEX "wireguard_ranges_organization_id_key" ON "wireguard_ranges"("organization_id");

ALTER TABLE "wireguard_ranges" ADD CONSTRAINT "wireguard_ranges_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE RESTRICT;

-- A node's address is one IPv4 host, unique in its organization.
ALTER TABLE "nodes" ADD COLUMN "wireguard_ip" INET,
ADD COLUMN "wireguard_public_key" VARCHAR(44),
ADD CONSTRAINT "nodes_wireguard_ip_host" CHECK ("wireguard_ip" IS NULL OR (family("wireguard_ip") = 4 AND masklen("wireguard_ip") = 32));

CREATE UNIQUE INDEX "nodes_organization_id_wireguard_ip_key" ON "nodes"("organization_id", "wireguard_ip");
