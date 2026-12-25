-- A removed server keeps its row, for the deployments that name it, and no longer its name: the same
-- machine installed again takes it back. Two servers an organization has never share one.
DROP INDEX "nodes_organization_id_name_key";
CREATE UNIQUE INDEX "nodes_organization_id_name_key" ON "nodes"("organization_id", "name")
  WHERE status <> 'removed';
