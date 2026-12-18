-- The purge function reads and changes every row of the tables it purges (ADR 0037, section 8):
-- `legal_acceptances` (#711) is under row security, so it carries the `shipkeep_purge` policy
-- too, for the migration role alone and while the purge runs only. An account's acceptances go
-- with it and an organization's DPA acceptances with it, by cascade. Left as it is when a database
-- applied 20261218235000_purge_policy_for_new_tables after the table already existed.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public'
      AND p.tablename = 'legal_acceptances' AND p.policyname = 'shipkeep_purge') THEN
    EXECUTE 'CREATE POLICY shipkeep_purge ON public.legal_acceptances TO CURRENT_USER'
      ' USING (pg_catalog.current_setting(''shipkeep.purging'', true) = ''on'')'
      ' WITH CHECK (pg_catalog.current_setting(''shipkeep.purging'', true) = ''on'')';
  END IF;
END $$;
