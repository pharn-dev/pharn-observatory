-- Deletes what is older than the history of each organization's plan. An error that is still seen keeps its row, and
-- loses only the commits it was not seen on for that long. It commits after each batch, so that a large first run holds
-- no locks for long. That is why the names are written with their schema: a procedure with SET search_path cannot commit.
CREATE PROCEDURE public.purge_expired_errors() LANGUAGE plpgsql AS $$
DECLARE
  organization record;
  deleted integer;
BEGIN
  FOR organization IN
    -- A plan without days here gives a NULL cutoff, and so deletes nothing.
    SELECT id, now() - make_interval(days => CASE plan_id
      WHEN 'free' THEN 30
      WHEN 'starter' THEN 30
      WHEN 'team' THEN 90
      WHEN 'growth' THEN 180
      WHEN 'scale' THEN 365
    END) AS cutoff
    FROM public.organizations
  LOOP
    LOOP
      -- The time is also in the outer condition: a row that is seen again meanwhile is checked again, and stays.
      DELETE FROM public.production_error_commits
      WHERE organization_id = organization.id AND last_seen_at < organization.cutoff
        AND (production_error_id, commit_sha) IN (
          SELECT production_error_id, commit_sha FROM public.production_error_commits
          WHERE organization_id = organization.id AND last_seen_at < organization.cutoff
          LIMIT 5000
        );
      GET DIAGNOSTICS deleted = ROW_COUNT;
      COMMIT;
      EXIT WHEN deleted = 0;
    END LOOP;
    -- An error is seen as late as the latest of its commits, so none of these has a commit left.
    LOOP
      DELETE FROM public.production_errors
      WHERE organization_id = organization.id AND last_seen_at < organization.cutoff
        AND id IN (
          SELECT id FROM public.production_errors
          WHERE organization_id = organization.id AND last_seen_at < organization.cutoff
          LIMIT 1000
        );
      GET DIAGNOSTICS deleted = ROW_COUNT;
      COMMIT;
      EXIT WHEN deleted = 0;
    END LOOP;
    -- The counters of the intake's limits only matter for two minutes.
    DELETE FROM public.intake_counters
    WHERE organization_id = organization.id AND minute < now() - interval '1 day';
    COMMIT;
  END LOOP;
END
$$;
--> statement-breakpoint
-- Every day at 04:20 UTC. pg_cron is missing only in a test database (0000_extensions.sql).
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.schedule('purge-expired-errors', '20 4 * * *', 'CALL public.purge_expired_errors()');
  END IF;
END
$$;
