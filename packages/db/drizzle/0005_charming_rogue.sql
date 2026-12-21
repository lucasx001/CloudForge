ALTER TABLE "agent_subagents" ADD COLUMN "cached_input_tokens" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_subagents" ADD COLUMN "generation_duration_ms" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_subagents" ADD COLUMN "ttft_ms" integer DEFAULT 0 NOT NULL;