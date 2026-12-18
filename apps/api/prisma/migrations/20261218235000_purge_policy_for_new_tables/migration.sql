-- The purge function reads and changes every row of the tables it purges (ADR 0037, section 8):
-- each table under row security carries its `shipkeep_purge` policy, for the migration role alone
-- and while the purge runs only. Tables that came with the quotas (#621: organization_quotas,
-- organization_usage) get it here; a table that has it already is left as it is.
DO $$ DECLARE item record; BEGIN
  FOR item IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity
      AND NOT EXISTS (SELECT 1 FROM pg_policies p
        WHERE p.schemaname = 'public' AND p.tablename = c.relname
          AND p.policyname = 'shipkeep_purge') LOOP
    EXECUTE format(
      'CREATE POLICY shipkeep_purge ON public.%I TO CURRENT_USER'
      ' USING (pg_catalog.current_setting(''shipkeep.purging'', true) = ''on'')'
      ' WITH CHECK (pg_catalog.current_setting(''shipkeep.purging'', true) = ''on'')',
      item.relname);
  END LOOP;
END $$;
