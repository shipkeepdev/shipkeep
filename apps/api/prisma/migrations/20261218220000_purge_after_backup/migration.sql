-- A purge never runs ahead of the backups (ADR 0037, section 8).
--
-- A restore must never bring back what a purge erased. The grace period keeps the `deleting` state
-- in the archives taken during it, so a restore brings that state back and the purge runs again.
-- But a purge that comes before any archive holds the request (the operator's `--now`, or backups
-- that stopped) would let a restore of the newest archive, taken before the request, revive what
-- it erased. So a due purge also waits until a backup that began after the request has succeeded:
-- `--now` means "at the next backup". An installation where no backup ever succeeded has no
-- archive to restore from, and waits for none.
--
-- The record, for the backup (deploy/control-plane/backup.sh, ADR 0026, #712): before its dump,
-- the operator's command `backup started` calls `shipkeep_backup_started()`; once the archive is
-- stored, `backup succeeded` calls `shipkeep_backup_succeeded()`, which marks the oldest run of
-- the last day that has not succeeded. A run's start comes before its dump's snapshot, so an
-- archive holds every change committed before it. The success is written after the dump: an
-- archive never holds its own, and a restored database waits for the next backup to purge again.

CREATE TABLE backup_runs (
  id uuid PRIMARY KEY,
  started_at timestamptz(6) NOT NULL,
  succeeded_at timestamptz(6),
  CONSTRAINT backup_runs_times CHECK (succeeded_at IS NULL OR succeeded_at >= started_at)
);
CREATE INDEX backup_runs_started_at_idx ON backup_runs(started_at);
-- Installation-wide, read and written by the functions below only: no grant to the runtime role.
REVOKE ALL ON backup_runs FROM PUBLIC;

-- A backup begins: its run, started now. Older runs go: archives are kept 30 days.
CREATE FUNCTION shipkeep_backup_started() RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  started timestamptz := pg_catalog.clock_timestamp();
BEGIN
  DELETE FROM public.backup_runs WHERE started_at < started - interval '90 days';
  INSERT INTO public.backup_runs (id, started_at) VALUES (public.shipkeep_uuidv7(), started);
  RETURN started;
END $$;
REVOKE ALL ON FUNCTION shipkeep_backup_started() FROM PUBLIC;

-- A backup's archive is stored: the oldest run of the last day not marked yet succeeded. Of two
-- runs at once, the earlier start is the one claimed: it covers no more than either archive holds.
-- Null when no run began in the last day.
CREATE FUNCTION shipkeep_backup_succeeded() RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  run uuid;
  started timestamptz;
BEGIN
  SELECT b.id, b.started_at INTO run, started FROM public.backup_runs b
    WHERE b.succeeded_at IS NULL AND b.started_at > pg_catalog.now() - interval '1 day'
      AND b.started_at <= pg_catalog.clock_timestamp()
    ORDER BY b.started_at LIMIT 1 FOR UPDATE;
  IF run IS NULL THEN RETURN NULL; END IF;
  UPDATE public.backup_runs SET succeeded_at = pg_catalog.clock_timestamp() WHERE id = run;
  RETURN started;
END $$;
REVOKE ALL ON FUNCTION shipkeep_backup_succeeded() FROM PUBLIC;

-- Whether an archive holds everything committed at `requested`: a backup that began after it
-- succeeded, or none ever succeeded on this installation.
CREATE FUNCTION shipkeep_backed_up_since(requested timestamptz) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT NOT EXISTS (SELECT 1 FROM public.backup_runs b WHERE b.succeeded_at IS NOT NULL)
    OR EXISTS (SELECT 1 FROM public.backup_runs b
      WHERE b.succeeded_at IS NOT NULL AND b.started_at > requested)
$$;
REVOKE ALL ON FUNCTION shipkeep_backed_up_since(timestamptz) FROM PUBLIC;

-- When an account asked for its deletion, as organizations record it.
ALTER TABLE users ADD COLUMN deletion_requested_at timestamptz(6);
UPDATE users SET deletion_requested_at = purge_at - interval '7 days' WHERE status = 'deleting';
ALTER TABLE users ADD CONSTRAINT users_deletion_requested
  CHECK ((status = 'deleting') = (deletion_requested_at IS NOT NULL)
    AND (purge_at IS NULL OR purge_at >= deletion_requested_at));

-- The one path that changes audit rows: a due purge waits for a backup taken after its request.
CREATE OR REPLACE FUNCTION shipkeep_purge(kind text, subject uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  previous_organization text := coalesce(pg_catalog.current_setting('app.org_id', true), '');
  previous_account text := coalesce(pg_catalog.current_setting('app.user_id', true), '');
  requested timestamptz;
  due boolean;
  result jsonb;
BEGIN
  IF subject IS NULL OR kind IS NULL OR kind NOT IN ('account', 'organization') THEN
    RAISE EXCEPTION 'purge_not_due' USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM pg_catalog.set_config('shipkeep.purging', 'on', true);
  PERFORM pg_catalog.set_config('app.user_id', '', true);
  IF kind = 'account' THEN
    SELECT u.deletion_requested_at, u.status = 'deleting' AND u.purge_at <= pg_catalog.now()
      INTO requested, due FROM public.users u WHERE u.id = subject;
  ELSE
    SELECT o.deletion_requested_at, o.purge_at <= pg_catalog.now()
      INTO requested, due FROM public.organizations o WHERE o.id = subject;
  END IF;
  -- Not due: the step below refuses. Due, but no archive holds the request yet: it waits.
  IF coalesce(due, false) AND NOT public.shipkeep_backed_up_since(requested) THEN
    result := jsonb_build_object('purged', false, 'reason', 'awaiting_backup',
      'organizations', '[]'::jsonb);
  ELSIF kind = 'account' THEN
    result := public.shipkeep_purge_account(subject);
  ELSE
    result := public.shipkeep_purge_organization(subject);
  END IF;
  PERFORM pg_catalog.set_config('shipkeep.purging', 'off', true);
  PERFORM pg_catalog.set_config('app.org_id', previous_organization, true);
  PERFORM pg_catalog.set_config('app.user_id', previous_account, true);
  RETURN result;
END $$;
REVOKE ALL ON FUNCTION shipkeep_purge(text, uuid) FROM PUBLIC;
