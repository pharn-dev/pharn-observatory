CREATE TABLE "ingest_keys" (
	"organization_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"github_repo_id" bigint NOT NULL,
	"environment" text NOT NULL,
	"key_hash" text NOT NULL,
	"visible_prefix" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "ingest_keys_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "ingest_keys_environment_check" CHECK ("ingest_keys"."environment" in ('production', 'staging', 'other')),
	CONSTRAINT "ingest_keys_key_hash_check" CHECK ("ingest_keys"."key_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "ingest_keys_visible_prefix_check" CHECK ("ingest_keys"."visible_prefix" ~ '^pharn_ik_[A-Za-z0-9_-]{8}$')
);
--> statement-breakpoint
ALTER TABLE "ingest_keys" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "intake_counters" (
	"organization_id" text NOT NULL,
	"scope" text NOT NULL,
	"minute" timestamp with time zone NOT NULL,
	"count" integer NOT NULL,
	"previous" integer NOT NULL,
	CONSTRAINT "intake_counters_organization_id_scope_pk" PRIMARY KEY("organization_id","scope")
);
--> statement-breakpoint
ALTER TABLE "intake_counters" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "production_error_commits" (
	"organization_id" text NOT NULL,
	"production_error_id" uuid NOT NULL,
	"commit_sha" text NOT NULL,
	"count" bigint NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "production_error_commits_pk" PRIMARY KEY("organization_id","production_error_id","commit_sha"),
	CONSTRAINT "production_error_commits_commit_sha_check" CHECK ("production_error_commits"."commit_sha" ~ '^[0-9a-f]{7,40}$'),
	CONSTRAINT "production_error_commits_count_check" CHECK ("production_error_commits"."count" > 0),
	CONSTRAINT "production_error_commits_seen_check" CHECK ("production_error_commits"."first_seen_at" <= "production_error_commits"."last_seen_at")
);
--> statement-breakpoint
ALTER TABLE "production_error_commits" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "production_errors" (
	"organization_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"github_repo_id" bigint NOT NULL,
	"environment" text NOT NULL,
	"signature" text NOT NULL,
	"class_name" text NOT NULL,
	"error_code" text,
	"origin" text NOT NULL,
	"frames" jsonb NOT NULL,
	"runtime_name" text NOT NULL,
	"runtime_version" text NOT NULL,
	"count" bigint NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"match_outcome" text,
	"match_commit_sha" text,
	"match_path" text,
	"match_line" integer,
	"match_change_id" uuid,
	"match_landed_sha" text,
	"match_pull_request_number" integer,
	"match_author_kind" text,
	"match_merged_at" timestamp with time zone,
	"match_line_uncovered" boolean,
	"matched_at" timestamp with time zone,
	CONSTRAINT "production_errors_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "production_errors_environment_check" CHECK ("production_errors"."environment" in ('production', 'staging', 'other')),
	CONSTRAINT "production_errors_origin_check" CHECK ("production_errors"."origin" in ('uncaught', 'rejection', 'handled')),
	CONSTRAINT "production_errors_signature_check" CHECK ("production_errors"."signature" ~ '^v1:[0-9a-f]{64}$'),
	CONSTRAINT "production_errors_count_check" CHECK ("production_errors"."count" > 0),
	CONSTRAINT "production_errors_seen_check" CHECK ("production_errors"."first_seen_at" <= "production_errors"."last_seen_at"),
	CONSTRAINT "production_errors_match_outcome_check" CHECK ("production_errors"."match_outcome" in ('matched', 'no_in_app_frame', 'no_commit', 'commit_unknown', 'file_changed_later', 'older_than_history', 'history_gap', 'list_truncated')),
	CONSTRAINT "production_errors_match_author_kind_check" CHECK ("production_errors"."match_author_kind" in ('agent', 'human')),
	CONSTRAINT "production_errors_matched_check" CHECK ("production_errors"."match_outcome" <> 'matched' or num_nulls("production_errors"."match_path", "production_errors"."match_line", "production_errors"."match_landed_sha") = 0)
);
--> statement-breakpoint
ALTER TABLE "production_errors" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "plan_id" text DEFAULT 'free' NOT NULL;--> statement-breakpoint
ALTER TABLE "ingest_keys" ADD CONSTRAINT "ingest_keys_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "intake_counters" ADD CONSTRAINT "intake_counters_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "production_error_commits" ADD CONSTRAINT "production_error_commits_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "production_error_commits" ADD CONSTRAINT "production_error_commits_error_fk" FOREIGN KEY ("organization_id","production_error_id") REFERENCES "public"."production_errors"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "production_errors" ADD CONSTRAINT "production_errors_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ingest_keys_organization_id_idx" ON "ingest_keys" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "ingest_keys_key_hash_unique" ON "ingest_keys" USING btree ("key_hash");--> statement-breakpoint
CREATE INDEX "intake_counters_organization_id_idx" ON "intake_counters" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "production_error_commits_organization_id_idx" ON "production_error_commits" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "production_error_commits_last_seen_at_idx" ON "production_error_commits" USING btree ("organization_id","last_seen_at");--> statement-breakpoint
CREATE INDEX "production_errors_organization_id_idx" ON "production_errors" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "production_errors_identity_unique" ON "production_errors" USING btree ("organization_id","github_repo_id","environment","signature");--> statement-breakpoint
CREATE INDEX "production_errors_last_seen_at_idx" ON "production_errors" USING btree ("organization_id","last_seen_at");--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_plan_id_check" CHECK ("organizations"."plan_id" in ('free', 'starter', 'team', 'growth', 'scale'));