import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { getPgPool } from "@/lib/db/pool";
import { schema } from "@/lib/db/schema";

export type AppDb = NodePgDatabase<typeof schema>;

const globalForDrizzle = globalThis as unknown as {
  __drizzleDb?: AppDb;
  __drizzlePoolRef?: unknown;
};

/**
 * 获取与 LangGraph PostgresSaver 共享同一 Neon pg.Pool 的 Drizzle ORM 实例。
 * 数据库表结构统一由 Drizzle Kit 迁移管理（`bun run db:migrate` / `bun run db:push`）。
 */
export function getDrizzleDb(): AppDb {
  const pool = getPgPool();

  if (
    globalForDrizzle.__drizzleDb &&
    globalForDrizzle.__drizzlePoolRef === pool
  ) {
    return globalForDrizzle.__drizzleDb;
  }

  const db = drizzle(pool, { schema });
  globalForDrizzle.__drizzleDb = db;
  globalForDrizzle.__drizzlePoolRef = pool;
  return db;
}
