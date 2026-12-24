-- Landed changes and the events of fix pull requests are kept as long as errors are. This is the procedure of
-- 0005_purge_expired_errors.sql, which has the reasons for its shape, with two more tables and the lock of a match. Its
-- job and its rights stay.
CREATE OR REPLACE PROCEDURE public.purge_expired_errors(budget interval DEFAULT '1 minute') LANGUAGE plpgsql AS $$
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
        OR (SELECT min(landed_at) FROM public.landed_changes WHERE organization_id = kept.id) < cutoff
        OR (SELECT min(opened_at) FROM public.fix_pull_requests WHERE organization_id = kept.id) < cutoff
      ORDER BY random()
    LOOP
      -- The lock of a match (matchError), until the COMMIT below. A match reads the history in several statements. A
      -- change deleted between two of them would leave it with a wrong answer for good. The lock comes before every
      -- DELETE, as a match takes it before it writes: in another order the two could wait for each other.
      PERFORM id FROM public.organizations WHERE id = organization.id FOR NO KEY UPDATE;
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
      -- Few at a time, because each takes up to 3000 files with it. The files never go first: a change that has lost some
      -- would look like one that did not touch them, and the match would name an older change.
      DELETE FROM public.landed_changes
      WHERE organization_id = organization.id AND id IN (
        SELECT id FROM public.landed_changes
        WHERE organization_id = organization.id AND landed_at < organization.cutoff
        ORDER BY landed_at
        LIMIT 50
      );
      DELETE FROM public.fix_pull_requests
      WHERE organization_id = organization.id AND opened_at < organization.cutoff
        AND (incident_id, github_repo_id, pull_request_number) IN (
          SELECT incident_id, github_repo_id, pull_request_number FROM public.fix_pull_requests
          WHERE organization_id = organization.id AND opened_at < organization.cutoff
          ORDER BY opened_at
          LIMIT 1000
        );
      COMMIT;
      IF clock_timestamp() >= stop_at THEN
        RETURN;
      END IF;
    END LOOP;
    EXIT WHEN NOT FOUND;
  END LOOP;
END
$$;
