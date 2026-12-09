-- Private addresses (ADR 0034). An environment's network on a server takes a /27 of the server's
-- container block, numbered 0 to 63, and each container of it a host, .2 to .30. A row stays after
-- its environment, its container or the network leaves: the control plane records on it the
-- version of the first private network set sent without it, and deletes it, which gives the /27 or
-- the address again, only once every server of the organization holds that version or a later
-- one. Until then a server that missed a set may still route or name what the row held.

-- One container's address per allocation and node: the composite key that container_addresses
-- refers to, so that an address always belongs to an allocation of its own node.
CREATE UNIQUE INDEX allocations_organization_id_id_node_id_key ON allocations(organization_id, id, node_id);

CREATE TABLE environment_subnets (
  organization_id uuid NOT NULL,
  node_id uuid NOT NULL,
  subnet_index smallint NOT NULL,
  -- Null once the environment is deleted: the row keeps the /27 until every server dropped it.
  project_id uuid,
  environment_id uuid,
  released_version bigint,
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  CONSTRAINT environment_subnets_pkey PRIMARY KEY (node_id, subnet_index),
  CONSTRAINT environment_subnets_index_check CHECK (subnet_index BETWEEN 0 AND 63),
  CONSTRAINT environment_subnets_released_version_check CHECK (released_version > 0),
  CONSTRAINT environment_subnets_environment_check CHECK ((project_id IS NULL) = (environment_id IS NULL)),
  CONSTRAINT environment_subnets_node_fkey FOREIGN KEY (organization_id, node_id)
    REFERENCES nodes(organization_id, id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT environment_subnets_environment_fkey FOREIGN KEY (organization_id, project_id, environment_id)
    REFERENCES environments(organization_id, project_id, id) ON DELETE SET NULL (project_id, environment_id) ON UPDATE RESTRICT
);
-- The composite key that container_addresses refers to.
CREATE UNIQUE INDEX environment_subnets_organization_id_node_id_subnet_index_key
  ON environment_subnets(organization_id, node_id, subnet_index);
-- An environment holds one /27 on a server at a time: a released one is no longer its.
CREATE UNIQUE INDEX environment_subnets_held_key ON environment_subnets(node_id, environment_id)
  WHERE released_version IS NULL AND environment_id IS NOT NULL;
CREATE INDEX environment_subnets_environment_id_idx ON environment_subnets(environment_id);

CREATE TABLE container_addresses (
  organization_id uuid NOT NULL,
  node_id uuid NOT NULL,
  subnet_index smallint NOT NULL,
  host smallint NOT NULL,
  -- Null once the allocation is deleted: the row keeps the address until every server dropped it.
  allocation_id uuid,
  released_version bigint,
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  CONSTRAINT container_addresses_pkey PRIMARY KEY (node_id, subnet_index, host),
  CONSTRAINT container_addresses_host_check CHECK (host BETWEEN 2 AND 30),
  CONSTRAINT container_addresses_released_version_check CHECK (released_version > 0),
  CONSTRAINT container_addresses_subnet_fkey FOREIGN KEY (organization_id, node_id, subnet_index)
    REFERENCES environment_subnets(organization_id, node_id, subnet_index) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT container_addresses_allocation_fkey FOREIGN KEY (organization_id, allocation_id, node_id)
    REFERENCES allocations(organization_id, id, node_id) ON DELETE SET NULL (allocation_id) ON UPDATE RESTRICT
);
CREATE UNIQUE INDEX container_addresses_allocation_id_key ON container_addresses(allocation_id)
  WHERE allocation_id IS NOT NULL AND released_version IS NULL;

ALTER TABLE environment_subnets ENABLE ROW LEVEL SECURITY;
ALTER TABLE environment_subnets FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON environment_subnets
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);

ALTER TABLE container_addresses ENABLE ROW LEVEL SECURITY;
ALTER TABLE container_addresses FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON container_addresses
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);
