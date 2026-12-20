-- The removal of a volume's data (ADR 0038, section 8, #732): the agent action it was last asked
-- with, which says whether it is under way or why it failed. The row goes with the data, once its
-- server said it is gone. An action removes one volume.
ALTER TABLE volumes ADD COLUMN removal_action_id uuid;
ALTER TABLE volumes ADD CONSTRAINT volumes_removal_action_id_key UNIQUE (removal_action_id);
ALTER TABLE volumes ADD CONSTRAINT volumes_removal_action_id_fkey FOREIGN KEY (removal_action_id)
  REFERENCES agent_actions(id) ON DELETE SET NULL ON UPDATE RESTRICT;

-- The row of a volume that is used never goes, whatever asks for it. The purge of a deleted
-- organization, whose servers are all removed, takes every row.
CREATE POLICY volumes_delete_detached ON volumes AS RESTRICTIVE FOR DELETE
  USING (detached_at IS NOT NULL
    OR pg_catalog.current_setting('shipkeep.purging', true) = 'on');
