-- An organization's purge touches nothing outside PostgreSQL before a backup holds its request
-- (ADR 0037, section 8).
--
-- The purge function waits for a backup that began after the request (`awaiting_backup`), but it
-- is the last step: the registry tags, the VictoriaMetrics series and the VictoriaLogs lines of a
-- due organization were deleted before it. A restore of the newest archive, taken before the
-- request, would then bring back rows that name images, series and lines already gone.
--
-- So the purge's runs see an organization only once it is due and backed up since its request
-- (`shipkeep_backed_up_since`, which also passes when no backup ever succeeded on the
-- installation): none of its steps begins before. The purge function keeps its own check.

CREATE OR REPLACE FUNCTION shipkeep_due_organizations(due timestamptz, most integer)
RETURNS TABLE (id uuid, deletion_requested_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_catalog.set_config('shipkeep.purging', 'on', true);
  RETURN QUERY SELECT o.id, o.deletion_requested_at FROM public.organizations o
    WHERE o.purge_at IS NOT NULL AND o.purge_at <= due
      AND public.shipkeep_backed_up_since(o.deletion_requested_at)
    ORDER BY o.purge_at, o.id LIMIT greatest(0, least(most, 1000));
  PERFORM pg_catalog.set_config('shipkeep.purging', 'off', true);
END $$;
REVOKE ALL ON FUNCTION shipkeep_due_organizations(timestamptz, integer) FROM PUBLIC;
