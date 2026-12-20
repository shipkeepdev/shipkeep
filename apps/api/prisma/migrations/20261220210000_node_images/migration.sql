-- The images each server was asked to pull (ADR 0030, #217), by the name and digest its Docker knows
-- them under. The control plane asks for the removal of these alone: whatever else is on the server's
-- Docker is not Shipkeep's. A row goes once the agent answered that the image is gone.
CREATE TABLE node_images (
  organization_id uuid NOT NULL,
  node_id uuid NOT NULL,
  reference varchar(512) NOT NULL CHECK (reference ~ '^[^@[:space:]]+@sha256:[0-9a-f]{64}$'),
  pulled_at timestamptz(6) NOT NULL,
  -- The action that last asked for its removal. Cleared when it is pulled again, so that the answer
  -- of a removal asked for before the pull changes nothing.
  removal_action_id uuid,
  removal_asked_at timestamptz(6),
  PRIMARY KEY (node_id, reference),
  CHECK ((removal_action_id IS NULL) = (removal_asked_at IS NULL)),
  CONSTRAINT node_images_node_fkey FOREIGN KEY (organization_id, node_id)
    REFERENCES nodes(organization_id, id) ON DELETE CASCADE ON UPDATE RESTRICT
);
CREATE INDEX node_images_organization_id_node_id_idx ON node_images(organization_id, node_id);

ALTER TABLE node_images ENABLE ROW LEVEL SECURITY;
ALTER TABLE node_images FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON node_images
  USING (organization_id = nullif(current_setting('app.org_id',true),'')::uuid)
  WITH CHECK (organization_id = nullif(current_setting('app.org_id',true),'')::uuid);
-- The purge function's policy (ADR 0037, section 8): the migration role alone, while it purges.
CREATE POLICY shipkeep_purge ON node_images TO CURRENT_USER
  USING (pg_catalog.current_setting('shipkeep.purging', true) = 'on')
  WITH CHECK (pg_catalog.current_setting('shipkeep.purging', true) = 'on');

-- What the servers were asked to pull before this table: the image of each release on the servers its
-- replicas were placed on, and of each database on its own, since their agents kept every one. The name
-- is the one `parseImageReference` gives: without tag, digest, Docker Hub's host or its `library/`. One
-- the server does not have after all is answered as gone.
INSERT INTO node_images (organization_id, node_id, reference, pulled_at)
SELECT organization_id, node_id, reference, max(pulled_at)
FROM (
  SELECT a.organization_id, a.node_id, a.created_at AS pulled_at,
    regexp_replace(regexp_replace(regexp_replace(regexp_replace(
      i.image, '@.*$', ''), ':[^/:]*$', ''), '^(index\.)?docker\.io/', ''), '^library/([^/]+)$', '\1')
      || '@' || i.digest AS reference
  FROM allocations a
  JOIN nodes n ON n.id = a.node_id AND n.status <> 'removed'
  JOIN LATERAL (
    SELECT r.image, r.image_digest AS digest FROM releases r WHERE r.id = a.release_id
    UNION ALL
    SELECT v.image, substring(v.image FROM '@(.*)$')
    FROM databases d CROSS JOIN LATERAL (VALUES (d.image), (d.previous_image)) AS v(image)
    WHERE d.id = a.database_id
  ) i ON i.digest ~ '^sha256:[0-9a-f]{64}$'
) held
WHERE length(reference) <= 512 AND reference ~ '^[^@[:space:]]+@sha256:[0-9a-f]{64}$'
GROUP BY organization_id, node_id, reference
ON CONFLICT DO NOTHING;
