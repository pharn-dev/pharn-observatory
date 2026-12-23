CREATE SCHEMA IF NOT EXISTS extensions;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_stat_statements WITH SCHEMA extensions;
--> statement-breakpoint
CREATE SCHEMA IF NOT EXISTS partman;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_partman WITH SCHEMA partman;
--> statement-breakpoint
-- pg_cron can exist only in the database that cron.database_name names, so a test database goes without it.
-- Any other database is an error: without pg_cron, no scheduled job would run and nothing would say so.
DO $$
BEGIN
  IF current_database() = current_setting('cron.database_name', true) THEN
    CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;
  ELSIF current_database() NOT LIKE 'observatory\_test\_%' THEN
    -- db:migrate prints the text of an error only when its code is in class 42 (src/storage/migrations.ts).
    RAISE EXCEPTION 'pg_cron belongs in the database that cron.database_name names: set DATABASE_URL to that one'
      USING ERRCODE = 'undefined_object';
  END IF;
END
$$;
--> statement-breakpoint
-- Supabase grants every new table, sequence and function in public to its API roles. This service has no such API.
-- It holds for what the role that runs the migrations creates from here on.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, service_role;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated, service_role;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated, service_role;
--> statement-breakpoint
-- Postgres itself lets every role execute a new function. Only a default for all schemas can take that back.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
