-- Deletes what is older than the history of each organization's plan. An error that is still seen keeps its row, and
-- loses only the commits it was not seen on for that long. It commits after each batch, so that a large first run holds
-- no locks for long. That is why the names are written with their schema: a procedure with SET search_path cannot commit.
-- Supabase cancels a statement of postgres after 2 minutes, and a CALL is one statement however often it commits. So a
-- run stops by itself after the batch in which its budget is used up, and the next run goes on.
CREATE PROCEDURE public.purge_expired_errors(budget interval DEFAULT '1 minute') LANGUAGE plpgsql AS $$
DECLARE
  stop_at CONSTANT timestamptz := clock_timestamp() + budget;
  organization record;
  deleted integer;
BEGIN
  -- Postgres would soon use one query plan for all organizations, and that can read every row of a large one.
  SET plan_cache_mode = force_custom_plan;
  -- The counters of the intake's limits only matter for two minutes.
  DELETE FROM public.intake_counters WHERE minute < now() - interval '1 day';
  COMMIT;
  LOOP
    -- One batch for each organization that has something to delete, then again, so that a large one holds up no other.
    -- The order is random, so that a run too short for all of them does not leave out the same ones each time.
    FOR organization IN
      SELECT id, cutoff FROM (
        -- A plan without days here gives a NULL cutoff, and so deletes nothing.
        SELECT id, now() - make_interval(days => CASE plan_id
          WHEN 'free' THEN 30
          WHEN 'starter' THEN 30
          WHEN 'team' THEN 90
          WHEN 'growth' THEN 180
          WHEN 'scale' THEN 365
        END) AS cutoff
        FROM public.organizations
      ) AS kept
      WHERE (SELECT min(last_seen_at) FROM public.production_error_commits WHERE organization_id = kept.id) < cutoff
        OR (SELECT min(last_seen_at) FROM public.production_errors WHERE organization_id = kept.id) < cutoff
      ORDER BY random()
    LOOP
      -- The time is also in the outer condition: a row that is seen again meanwhile is checked again, and stays.
      DELETE FROM public.production_error_commits
      WHERE organization_id = organization.id AND last_seen_at < organization.cutoff
        AND (production_error_id, commit_sha) IN (
          SELECT production_error_id, commit_sha FROM public.production_error_commits
          WHERE organization_id = organization.id AND last_seen_at < organization.cutoff
          ORDER BY last_seen_at
          LIMIT 5000
        );
      GET DIAGNOSTICS deleted = ROW_COUNT;
      -- An error is seen as late as the latest of its commits, so none of these has a commit left.
      IF deleted = 0 THEN
        DELETE FROM public.production_errors
        WHERE organization_id = organization.id AND last_seen_at < organization.cutoff
          AND id IN (
            SELECT id FROM public.production_errors
            WHERE organization_id = organization.id AND last_seen_at < organization.cutoff
            ORDER BY last_seen_at
            LIMIT 1000
          );
      END IF;
      COMMIT;
      IF clock_timestamp() >= stop_at THEN
        RETURN;
      END IF;
    END LOOP;
    EXIT WHEN NOT FOUND;
  END LOOP;
END
$$;
--> statement-breakpoint
-- Every hour, at 20 minutes past. pg_cron is missing only in a test database (0000_extensions.sql).
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.schedule('purge-expired-errors', '20 * * * *', 'CALL public.purge_expired_errors()');
  END IF;
END
$$;
