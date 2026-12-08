ALTER TABLE "agent_tasks" ADD COLUMN "active_run_id" text;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "active_run_base_msg_count" integer;--> statement-breakpoint
ALTER TABLE "agent_tasks" ADD COLUMN "active_run_user_prompt" text;