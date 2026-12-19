CREATE TABLE "repo_env_snapshots" (
	"id" text PRIMARY KEY NOT NULL,
	"repo_full_name" text NOT NULL,
	"base_branch" text NOT NULL,
	"snapshot_id" text NOT NULL,
	"snapshot_name" text NOT NULL,
	"lockfile_hash" text DEFAULT '' NOT NULL,
	"setup_command" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'ready' NOT NULL,
	"last_used_at" bigint NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_repo_env_snapshots_repo" ON "repo_env_snapshots" USING btree ("repo_full_name");--> statement-breakpoint
CREATE INDEX "idx_repo_env_snapshots_last_used" ON "repo_env_snapshots" USING btree ("last_used_at");