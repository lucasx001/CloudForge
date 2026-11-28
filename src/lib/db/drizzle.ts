import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { ensurePgSchema, getPgPool } from "@/lib/db/pool";
import { schema } from "@/lib/db/schema";

export type AppDb = NodePgDatabase<typeof schema>;

const globalForDrizzle = globalThis as unknown as {
  __drizzleDb?: AppDb;
  __drizzlePoolRef?: unknown;
};

/**
 * 获取与 LangGraph PostgresSaver 共享同一 Neon pg.Pool 的 Drizzle ORM 实例，
 * 并确保业务表已在首次请求时自动初始化（也可通过 `bun run db:push` 手动同步）。
 */
export async function getDrizzleDb(): Promise<AppDb> {
  const pool = await ensurePgSchema();

  if (globalForDrizzle.__drizzleDb && globalForDrizzle.__drizzlePoolRef === pool) {
    return globalForDrizzle.__drizzleDb;
  }

  const db = drizzle(pool, { schema });
  globalForDrizzle.__drizzleDb = db;
  globalForDrizzle.__drizzlePoolRef = pool;
  return db;
}

export function getDrizzleDbSync(): AppDb {
  const pool = getPgPool();
  if (globalForDrizzle.__drizzleDb && globalForDrizzle.__drizzlePoolRef === pool) {
    return globalForDrizzle.__drizzleDb;
  }
  const db = drizzle(pool, { schema });
  globalForDrizzle.__drizzleDb = db;
  globalForDrizzle.__drizzlePoolRef = pool;
  return db;
}
