CREATE TABLE "agent_attachments" (
	"id" text PRIMARY KEY NOT NULL,
	"thread_id" text NOT NULL,
	"user_id" text NOT NULL,
	"r2_bucket" text NOT NULL,
	"r2_key" text NOT NULL,
	"filename" text NOT NULL,
	"mime_type" text NOT NULL,
	"byte_size" integer NOT NULL,
	"category" text NOT NULL,
	"status" text DEFAULT 'uploading' NOT NULL,
	"sandbox_rel_path" text NOT NULL,
	"extracted_text" text,
	"meta_label" text,
	"warning_text" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "agent_attachments_r2_key_unique" UNIQUE("r2_key")
);
--> statement-breakpoint
CREATE TABLE "r2_bucket_quotas" (
	"bucket_name" text PRIMARY KEY NOT NULL,
	"tracked_used_bytes" bigint DEFAULT 0 NOT NULL,
	"external_used_bytes" bigint DEFAULT 0 NOT NULL,
	"reserved_bytes" bigint DEFAULT 0 NOT NULL,
	"object_count" integer DEFAULT 0 NOT NULL,
	"last_reconciled_at" bigint DEFAULT 0 NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_attachments" ADD CONSTRAINT "agent_attachments_thread_id_agent_tasks_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."agent_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_attachments" ADD CONSTRAINT "agent_attachments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_agent_attachments_thread_id" ON "agent_attachments" USING btree ("thread_id");--> statement-breakpoint
CREATE INDEX "idx_agent_attachments_user_id" ON "agent_attachments" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_agent_attachments_status_created" ON "agent_attachments" USING btree ("status","created_at");