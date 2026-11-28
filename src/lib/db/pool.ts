import pg from "pg";

const { Pool } = pg;

const globalForPg = globalThis as unknown as {
  __neonPgPool?: pg.Pool;
  __neonPgConnStr?: string;
  __neonSchemaReadyPromise?: Promise<void>;
};

export function getDatabaseUrl(): string | null {
  const url =
    process.env.DATABASE_URL?.trim() ||
    process.env.POSTGRES_URL?.trim() ||
    process.env.NEON_DATABASE_URL?.trim();
  return url || null;
}

export function isDatabaseConfigured(): boolean {
  return Boolean(getDatabaseUrl());
}

export function requireDatabaseUrl(): string {
  const url = getDatabaseUrl();
  if (!url) {
    throw new Error(
      "未配置 DATABASE_URL（Neon PostgreSQL 连接字符串）。请在 Vercel 环境变量或本地 .env.local 中配置 DATABASE_URL=postgresql://..."
    );
  }
  return url;
}

function shouldUseSsl(connectionString: string): boolean {
  const lower = connectionString.toLowerCase();
  if (lower.includes("sslmode=disable")) return false;
  if (
    lower.includes("localhost") ||
    lower.includes("127.0.0.1") ||
    lower.includes("::1")
  ) {
    return lower.includes("sslmode=require");
  }
  return true;
}

export function getPgPool(): pg.Pool {
  const connectionString = requireDatabaseUrl();

  if (
    globalForPg.__neonPgPool &&
    globalForPg.__neonPgConnStr === connectionString
  ) {
    return globalForPg.__neonPgPool;
  }

  if (globalForPg.__neonPgPool) {
    void globalForPg.__neonPgPool.end().catch(() => {});
    globalForPg.__neonSchemaReadyPromise = undefined;
  }

  const pool = new Pool({
    connectionString,
    // Vercel Serverless + Neon PgBouncer 友好配置：限制单实例连接数并快速回收空闲连接
    max: 5,
    idleTimeoutMillis: 20_000,
    connectionTimeoutMillis: 10_000,
    ssl: shouldUseSsl(connectionString)
      ? { rejectUnauthorized: false }
      : undefined,
  });

  globalForPg.__neonPgPool = pool;
  globalForPg.__neonPgConnStr = connectionString;
  return pool;
}

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    github_user_id BIGINT UNIQUE NOT NULL,
    login TEXT NOT NULL,
    name TEXT,
    avatar_url TEXT,
    email TEXT,
    access_token_enc TEXT NOT NULL,
    refresh_token_enc TEXT,
    token_expires_at BIGINT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at)`,
  `CREATE TABLE IF NOT EXISTS oauth_states (
    state TEXT PRIMARY KEY,
    return_to TEXT NOT NULL DEFAULT '/',
    expires_at BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS github_installations (
    installation_id BIGINT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    account_login TEXT NOT NULL,
    account_type TEXT NOT NULL,
    account_avatar_url TEXT,
    repository_selection TEXT NOT NULL DEFAULT 'selected',
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_installations_user_id ON github_installations(user_id)`,
  `CREATE TABLE IF NOT EXISTS agent_tasks (
    id TEXT PRIMARY KEY,
    user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    repo_full_name TEXT NOT NULL,
    base_branch TEXT,
    work_branch TEXT,
    sandbox_id TEXT,
    task_prompt TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    pr_url TEXT,
    pr_number INTEGER,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  )`,
  `ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS sandbox_id TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_agent_tasks_user_id ON agent_tasks(user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_tasks_created_at ON agent_tasks(created_at DESC)`,
];

export async function ensurePgSchema(): Promise<pg.Pool> {
  const pool = getPgPool();

  if (!globalForPg.__neonSchemaReadyPromise) {
    globalForPg.__neonSchemaReadyPromise = (async () => {
      for (const sql of SCHEMA_STATEMENTS) {
        await pool.query(sql);
      }
    })().catch((err) => {
      globalForPg.__neonSchemaReadyPromise = undefined;
      throw err;
    });
  }

  await globalForPg.__neonSchemaReadyPromise;
  return pool;
}
