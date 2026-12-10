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
    // Vercel Serverless + Neon PgBouncer 友好配置：限制连接数、开启 TCP KeepAlive 并为冷启动预留充足连接超时
    max: 5,
    idleTimeoutMillis: 20_000,
    connectionTimeoutMillis: 25_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    ssl: shouldUseSsl(connectionString)
      ? { rejectUnauthorized: false }
      : undefined,
  });

  pool.on("error", (err) => {
    console.error("[pg.Pool] Idle client error:", err.message);
  });

  globalForPg.__neonPgPool = pool;
  globalForPg.__neonPgConnStr = connectionString;
  return pool;
}

function extractErrorText(err: unknown): string {
  const parts: string[] = [];
  let cur: unknown = err;
  for (let depth = 0; depth < 4 && cur; depth += 1) {
    if (cur instanceof Error) {
      parts.push(cur.message);
      const code = (cur as Error & { code?: string }).code;
      if (code) parts.push(code);
      cur = (cur as Error & { cause?: unknown }).cause;
    } else if (typeof cur === "string") {
      parts.push(cur);
      break;
    } else {
      break;
    }
  }
  return parts.join(" ").toLowerCase();
}

export function isTransientPgConnectionError(err: unknown): boolean {
  const text = extractErrorText(err);
  return (
    text.includes("connection terminated") ||
    text.includes("connection timeout") ||
    text.includes("timeout exceeded when trying to connect") ||
    text.includes("econnreset") ||
    text.includes("etimedout") ||
    text.includes("epipe") ||
    text.includes("socket hang up")
  );
}

/**
 * 针对 Neon Serverless 冷启动或 PgBouncer 回收空闲连接引发的瞬断，对只读查询自动重试一次。
 */
export async function withPgRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isTransientPgConnectionError(err)) {
      throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    return await fn();
  }
}
