-- The first shipkeep.yml of an application deployed in one click (ADR 0039, section 2), written to
-- its repository as a durable external operation.
ALTER TABLE external_operations DROP CONSTRAINT external_operations_kind_check;
ALTER TABLE external_operations ADD CONSTRAINT external_operations_kind_check
  CHECK (kind IN ('registry_tag_deletion', 'repository_config_change', 'repository_config_creation',
    'organization_registry_purge', 'organization_metrics_purge', 'organization_logs_purge',
    'backup_upload_start', 'backup_upload_completion', 'backup_removal', 'commit_status'));

-- Where that file stands while the branch the application follows does not hold it. Null once it
-- does, as for every application there is now. The pull request stays while it is proposed again.
ALTER TABLE applications
  ADD COLUMN config_file_state varchar(16),
  ADD COLUMN config_file_refusal varchar(64) CHECK (config_file_refusal ~ '^[a-z][a-z0-9_]*$'),
  ADD COLUMN config_pull_request integer CHECK (config_pull_request > 0),
  ADD CONSTRAINT applications_config_file_check CHECK (
    CASE config_file_state
      WHEN 'writing' THEN source = 'git' AND config_file_refusal IS NULL
      WHEN 'refused' THEN source = 'git' AND config_file_refusal IS NOT NULL
      WHEN 'proposed' THEN source = 'git' AND config_file_refusal IS NULL
        AND config_pull_request IS NOT NULL
      ELSE config_file_state IS NULL AND config_file_refusal IS NULL
        AND config_pull_request IS NULL
    END);
