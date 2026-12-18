-- A deletion request and a backup's start, ordered by a lock (ADR 0037, section 8).
--
-- A purge waits for a backup that began after its request (20261218220000_purge_after_backup).
-- The request's time came from its transaction, and a run's start from its own: a request whose
-- transaction began before a run's start, but committed after that run's dump took its snapshot,
-- was missing from the archive, yet looked covered by it.
--
-- A transaction-level advisory lock orders them. Every transaction that marks an account or an
-- organization `deleting` takes it shared, and reads its time from the database once it holds it;
-- a backup's start takes it exclusively, and reads its time the same way. So:
-- - a request dated before a run's start held the lock first: the start waited for it to commit,
--   and the run's dump, taken once the start is recorded, holds it;
-- - a request that waited for a start is dated after it: that run does not count it.
-- Times are kept to the millisecond, as the application keeps them: a request's is rounded up and
-- a run's start down, so that neither rounding can make a run count a request it does not hold.
-- The lock is the pair (7315350, 0), apart from the application's other advisory locks.

CREATE FUNCTION shipkeep_deletion_requested_at() RETURNS timestamptz
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(7315350, 0);
  RETURN pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp())
    + interval '1 millisecond';
END $$;
REVOKE ALL ON FUNCTION shipkeep_deletion_requested_at() FROM PUBLIC;

CREATE OR REPLACE FUNCTION shipkeep_backup_started() RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  started timestamptz;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(7315350, 0);
  started := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  DELETE FROM public.backup_runs WHERE started_at < started - interval '90 days';
  INSERT INTO public.backup_runs (id, started_at) VALUES (public.shipkeep_uuidv7(), started);
  RETURN started;
END $$;
REVOKE ALL ON FUNCTION shipkeep_backup_started() FROM PUBLIC;
