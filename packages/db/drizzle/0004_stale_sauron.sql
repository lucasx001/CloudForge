CREATE TABLE "agent_subagents" (
	"id" text PRIMARY KEY NOT NULL,
	"thread_id" text NOT NULL,
	"parent_run_id" text,
	"batch_id" text DEFAULT '' NOT NULL,
	"role" text NOT NULL,
	"title" text NOT NULL,
	"prompt" text NOT NULL,
	"scope_paths" text,
	"model" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"step_count" integer DEFAULT 0 NOT NULL,
	"tool_call_count" integer DEFAULT 0 NOT NULL,
	"mutated" integer DEFAULT 0 NOT NULL,
	"duration_ms" integer DEFAULT 0 NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"summary" text,
	"error_text" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"finished_at" bigint
);
--> statement-breakpoint
ALTER TABLE "agent_subagents" ADD CONSTRAINT "agent_subagents_thread_id_agent_tasks_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."agent_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_agent_subagents_thread_id" ON "agent_subagents" USING btree ("thread_id");--> statement-breakpoint
CREATE INDEX "idx_agent_subagents_thread_created" ON "agent_subagents" USING btree ("thread_id","created_at");