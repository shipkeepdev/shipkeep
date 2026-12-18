-- A backup's success marks its own run, and only it (ADR 0037, section 8).
--
-- `shipkeep_backup_succeeded()` marked the oldest run of the last day not marked yet, whichever
-- backup it was. A backup whose start could not be recorded, or two backups at once (the timer
-- and one run by hand), could therefore mark another run's start: an archive taken before a
-- deletion request could vouch for a run that began after it, and whose own archive failed.
--
-- Each run now has an identity. `shipkeep_backup_started()` answers its id with its start, and
-- `shipkeep_backup_succeeded(run)` marks exactly that run, once, if it began within the last day.
-- backup.sh keeps the id between the two, in one process (`create --s3 --record`); a backup whose
-- start was not recorded marks nothing. The start keeps the lock that orders it with deletion
-- requests (20261219010000_backup_gate_lock).

DROP FUNCTION shipkeep_backup_started();
CREATE FUNCTION shipkeep_backup_started() RETURNS TABLE (run uuid, started timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(7315350, 0);
  started := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  run := public.shipkeep_uuidv7();
  DELETE FROM public.backup_runs b WHERE b.started_at < started - interval '90 days';
  INSERT INTO public.backup_runs (id, started_at) VALUES (run, started);
  RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION shipkeep_backup_started() FROM PUBLIC;

-- The archive of this run is stored: its start, or null when the run is unknown, marked already,
-- or older than a day, and nothing is marked.
DROP FUNCTION shipkeep_backup_succeeded();
CREATE FUNCTION shipkeep_backup_succeeded(run uuid) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  started timestamptz;
BEGIN
  UPDATE public.backup_runs b SET succeeded_at = pg_catalog.clock_timestamp()
    WHERE b.id = run AND b.succeeded_at IS NULL
      AND b.started_at > pg_catalog.now() - interval '1 day'
    RETURNING b.started_at INTO started;
  RETURN started;
END $$;
REVOKE ALL ON FUNCTION shipkeep_backup_succeeded(uuid) FROM PUBLIC;
