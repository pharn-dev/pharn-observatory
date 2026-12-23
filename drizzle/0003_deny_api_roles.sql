-- Drizzle creates this table before it runs the first migration. With it, every table has row level security.
ALTER TABLE drizzle.__drizzle_migrations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- 0000 took back the API roles' default grants on tables and sequences, not those on functions. Supabase's Data API
-- offers a function in public as an endpoint, and one with SECURITY DEFINER reads past row level security.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated, service_role;
--> statement-breakpoint
-- Postgres lets every role call a new function. Only a statement without a schema takes that back.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
