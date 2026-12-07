import pg from "pg";

const { Pool } = pg;

const globalForPg = globalThis as unknown as {
  __neonPgPool?: pg.Pool;
  __neonPgConnStr?: string;
};

export function getDatabaseUrl(): string | null {
  return process.env.DATABASE_URL?.trim() || null;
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
