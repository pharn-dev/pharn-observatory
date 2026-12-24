CREATE TABLE "fix_pull_requests" (
	"organization_id" text NOT NULL,
	"incident_id" text NOT NULL,
	"github_repo_id" bigint NOT NULL,
	"pull_request_number" integer NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	CONSTRAINT "fix_pull_requests_pk" PRIMARY KEY("organization_id","incident_id","github_repo_id","pull_request_number"),
	CONSTRAINT "fix_pull_requests_incident_id_check" CHECK ("fix_pull_requests"."incident_id" ~ '^[A-Za-z0-9_-]{1,64}$'),
	CONSTRAINT "fix_pull_requests_number_check" CHECK ("fix_pull_requests"."pull_request_number" > 0)
);
--> statement-breakpoint
ALTER TABLE "fix_pull_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "landed_change_files" (
	"organization_id" text NOT NULL,
	"landed_change_id" uuid NOT NULL,
	"path" text NOT NULL,
	"old_path" text,
	"status" text NOT NULL,
	"added_lines" jsonb NOT NULL,
	"hunks" jsonb NOT NULL,
	"lines_truncated" boolean NOT NULL,
	"uncovered_lines" integer[],
	CONSTRAINT "landed_change_files_pk" PRIMARY KEY("organization_id","landed_change_id","path"),
	CONSTRAINT "landed_change_files_status_check" CHECK ("landed_change_files"."status" in ('added', 'modified', 'renamed', 'deleted', 'other'))
);
--> statement-breakpoint
ALTER TABLE "landed_change_files" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "landed_changes" (
	"organization_id" text NOT NULL,
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"github_repo_id" bigint NOT NULL,
	"head_sha" text NOT NULL,
	"base_sha" text,
	"landed_at" timestamp with time zone NOT NULL,
	"files_listed" boolean NOT NULL,
	"files_truncated" boolean NOT NULL,
	"verdict" text,
	"agent_hint" text,
	"pull_request_number" integer,
	"merged_at" timestamp with time zone,
	"author_kind" text,
	"incident_ids" text[] NOT NULL,
	CONSTRAINT "landed_changes_organization_id_id_pk" PRIMARY KEY("organization_id","id"),
	CONSTRAINT "landed_changes_head_sha_check" CHECK ("landed_changes"."head_sha" ~ '^[0-9a-f]{40}$'),
	CONSTRAINT "landed_changes_base_sha_check" CHECK ("landed_changes"."base_sha" ~ '^[0-9a-f]{40}$'),
	CONSTRAINT "landed_changes_verdict_check" CHECK ("landed_changes"."verdict" in ('pass', 'warn', 'fail')),
	CONSTRAINT "landed_changes_author_kind_check" CHECK ("landed_changes"."author_kind" in ('agent', 'human')),
	CONSTRAINT "landed_changes_pull_request_check" CHECK (num_nulls("landed_changes"."pull_request_number", "landed_changes"."merged_at") in (0, 2))
);
--> statement-breakpoint
ALTER TABLE "landed_changes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "fix_pull_requests" ADD CONSTRAINT "fix_pull_requests_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "landed_change_files" ADD CONSTRAINT "landed_change_files_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "landed_change_files" ADD CONSTRAINT "landed_change_files_change_fk" FOREIGN KEY ("organization_id","landed_change_id") REFERENCES "public"."landed_changes"("organization_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "landed_changes" ADD CONSTRAINT "landed_changes_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "fix_pull_requests_organization_id_idx" ON "fix_pull_requests" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "fix_pull_requests_opened_at_idx" ON "fix_pull_requests" USING btree ("organization_id","opened_at");--> statement-breakpoint
CREATE INDEX "landed_change_files_organization_id_idx" ON "landed_change_files" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "landed_changes_organization_id_idx" ON "landed_changes" USING btree ("organization_id");--> statement-breakpoint
CREATE UNIQUE INDEX "landed_changes_head_sha_unique" ON "landed_changes" USING btree ("organization_id","github_repo_id","head_sha");--> statement-breakpoint
CREATE INDEX "landed_changes_base_sha_idx" ON "landed_changes" USING btree ("organization_id","github_repo_id","base_sha");--> statement-breakpoint
CREATE INDEX "landed_changes_landed_at_idx" ON "landed_changes" USING btree ("organization_id","landed_at");--> statement-breakpoint
CREATE INDEX "production_errors_commit_unknown_idx" ON "production_errors" USING btree ("organization_id","github_repo_id","match_commit_sha") WHERE "production_errors"."match_outcome" = 'commit_unknown';--> statement-breakpoint
CREATE INDEX "production_errors_pending_idx" ON "production_errors" USING btree ("organization_id","github_repo_id") WHERE "production_errors"."match_outcome" is null;--> statement-breakpoint
CREATE INDEX "production_errors_match_change_id_idx" ON "production_errors" USING btree ("organization_id","match_change_id") WHERE "production_errors"."match_change_id" is not null;