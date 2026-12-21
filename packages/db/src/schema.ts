import {
  bigint,
  index,
  integer,
  pgTable,
  text,
} from "drizzle-orm/pg-core";

export const users = pgTable("users", {
  id: text("id").primaryKey(),
  github_user_id: bigint("github_user_id", { mode: "number" })
    .notNull()
    .unique(),
  login: text("login").notNull(),
  name: text("name"),
  avatar_url: text("avatar_url"),
  email: text("email"),
  access_token_enc: text("access_token_enc").notNull(),
  refresh_token_enc: text("refresh_token_enc"),
  token_expires_at: bigint("token_expires_at", { mode: "number" }),
  created_at: bigint("created_at", { mode: "number" }).notNull(),
  updated_at: bigint("updated_at", { mode: "number" }).notNull(),
});

export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    user_id: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expires_at: bigint("expires_at", { mode: "number" }).notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
  },
  (table) => [
    index("idx_sessions_user_id").on(table.user_id),
    index("idx_sessions_expires_at").on(table.expires_at),
  ]
);

export const oauthStates = pgTable("oauth_states", {
  state: text("state").primaryKey(),
  return_to: text("return_to").notNull().default("/"),
  expires_at: bigint("expires_at", { mode: "number" }).notNull(),
});

export const githubInstallations = pgTable(
  "github_installations",
  {
    installation_id: bigint("installation_id", { mode: "number" }).primaryKey(),
    user_id: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    account_login: text("account_login").notNull(),
    account_type: text("account_type").notNull(),
    account_avatar_url: text("account_avatar_url"),
    repository_selection: text("repository_selection")
      .notNull()
      .default("selected"),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    updated_at: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [index("idx_installations_user_id").on(table.user_id)]
);

export const agentTasks = pgTable(
  "agent_tasks",
  {
    id: text("id").primaryKey(),
    user_id: text("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    repo_full_name: text("repo_full_name").notNull(),
    base_branch: text("base_branch"),
    work_branch: text("work_branch"),
    sandbox_id: text("sandbox_id"),
    task_prompt: text("task_prompt").notNull(),
    status: text("status").notNull().default("running"),
    active_run_id: text("active_run_id"),
    active_run_base_msg_count: integer("active_run_base_msg_count"),
    active_run_user_prompt: text("active_run_user_prompt"),
    pr_url: text("pr_url"),
    pr_number: integer("pr_number"),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    updated_at: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    index("idx_agent_tasks_user_id").on(table.user_id),
    index("idx_agent_tasks_created_at").on(table.created_at),
  ]
);

export const r2BucketQuotas = pgTable("r2_bucket_quotas", {
  bucket_name: text("bucket_name").primaryKey(),
  tracked_used_bytes: bigint("tracked_used_bytes", { mode: "number" })
    .notNull()
    .default(0),
  external_used_bytes: bigint("external_used_bytes", { mode: "number" })
    .notNull()
    .default(0),
  reserved_bytes: bigint("reserved_bytes", { mode: "number" })
    .notNull()
    .default(0),
  object_count: integer("object_count").notNull().default(0),
  last_reconciled_at: bigint("last_reconciled_at", { mode: "number" })
    .notNull()
    .default(0),
  updated_at: bigint("updated_at", { mode: "number" }).notNull(),
});

export const agentAttachments = pgTable(
  "agent_attachments",
  {
    id: text("id").primaryKey(),
    thread_id: text("thread_id")
      .notNull()
      .references(() => agentTasks.id, { onDelete: "cascade" }),
    user_id: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    r2_bucket: text("r2_bucket").notNull(),
    r2_key: text("r2_key").notNull().unique(),
    filename: text("filename").notNull(),
    mime_type: text("mime_type").notNull(),
    byte_size: integer("byte_size").notNull(),
    category: text("category").notNull(),
    status: text("status").notNull().default("uploading"),
    sandbox_rel_path: text("sandbox_rel_path").notNull(),
    extracted_text: text("extracted_text"),
    meta_label: text("meta_label"),
    warning_text: text("warning_text"),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    updated_at: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    index("idx_agent_attachments_thread_id").on(table.thread_id),
    index("idx_agent_attachments_user_id").on(table.user_id),
    index("idx_agent_attachments_status_created").on(
      table.status,
      table.created_at
    ),
  ]
);

export const repoEnvSnapshots = pgTable(
  "repo_env_snapshots",
  {
    id: text("id").primaryKey(),
    repo_full_name: text("repo_full_name").notNull(),
    base_branch: text("base_branch").notNull(),
    snapshot_id: text("snapshot_id").notNull(),
    snapshot_name: text("snapshot_name").notNull(),
    lockfile_hash: text("lockfile_hash").notNull().default(""),
    setup_command: text("setup_command").notNull().default(""),
    status: text("status").notNull().default("ready"),
    last_used_at: bigint("last_used_at", { mode: "number" }).notNull(),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    updated_at: bigint("updated_at", { mode: "number" }).notNull(),
  },
  (table) => [
    index("idx_repo_env_snapshots_repo").on(table.repo_full_name),
    index("idx_repo_env_snapshots_last_used").on(table.last_used_at),
  ]
);

export const agentSubagents = pgTable(
  "agent_subagents",
  {
    id: text("id").primaryKey(),
    thread_id: text("thread_id")
      .notNull()
      .references(() => agentTasks.id, { onDelete: "cascade" }),
    parent_run_id: text("parent_run_id"),
    batch_id: text("batch_id").notNull().default(""),
    role: text("role").notNull(),
    title: text("title").notNull(),
    prompt: text("prompt").notNull(),
    scope_paths: text("scope_paths"),
    model: text("model").notNull(),
    status: text("status").notNull().default("running"),
    step_count: integer("step_count").notNull().default(0),
    tool_call_count: integer("tool_call_count").notNull().default(0),
    mutated: integer("mutated").notNull().default(0),
    duration_ms: integer("duration_ms").notNull().default(0),
    input_tokens: integer("input_tokens").notNull().default(0),
    cached_input_tokens: integer("cached_input_tokens").notNull().default(0),
    output_tokens: integer("output_tokens").notNull().default(0),
    generation_duration_ms: integer("generation_duration_ms").notNull().default(0),
    ttft_ms: integer("ttft_ms").notNull().default(0),
    summary: text("summary"),
    error_text: text("error_text"),
    created_at: bigint("created_at", { mode: "number" }).notNull(),
    updated_at: bigint("updated_at", { mode: "number" }).notNull(),
    finished_at: bigint("finished_at", { mode: "number" }),
  },
  (table) => [
    index("idx_agent_subagents_thread_id").on(table.thread_id),
    index("idx_agent_subagents_thread_created").on(
      table.thread_id,
      table.created_at
    ),
  ]
);

export const schema = {
  users,
  sessions,
  oauthStates,
  githubInstallations,
  agentTasks,
  agentSubagents,
  r2BucketQuotas,
  agentAttachments,
  repoEnvSnapshots,
};

export type UserRow = typeof users.$inferSelect;
export type NewUserRow = typeof users.$inferInsert;
export type SessionRow = typeof sessions.$inferSelect;
export type InstallationRow = typeof githubInstallations.$inferSelect;
export type AgentTaskRow = typeof agentTasks.$inferSelect;
export type AgentSubagentRow = typeof agentSubagents.$inferSelect;
export type NewAgentSubagentRow = typeof agentSubagents.$inferInsert;
export type R2BucketQuotaRow = typeof r2BucketQuotas.$inferSelect;
export type AgentAttachmentRow = typeof agentAttachments.$inferSelect;
export type NewAgentAttachmentRow = typeof agentAttachments.$inferInsert;
export type RepoEnvSnapshotRow = typeof repoEnvSnapshots.$inferSelect;
