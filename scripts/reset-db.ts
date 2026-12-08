import { Client } from "pg";

const REQUIRED_CONFIRMATION = "RESET_NEON_DB";

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

async function main() {
  const confirmation = process.env.CONFIRM_DB_RESET?.trim();
  if (confirmation !== REQUIRED_CONFIRMATION) {
    throw new Error(
      `Refusing to reset database: CONFIRM_DB_RESET must equal "${REQUIRED_CONFIRMATION}".`
    );
  }

  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error("Missing required environment variable: DATABASE_URL");
  }

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    await client.query("BEGIN");

    // 1. 清理 Drizzle 迁移记录 schema，确保后续 bun run db:migrate 从头幂等重建所有业务表
    await client.query("DROP SCHEMA IF EXISTS drizzle CASCADE");

    // 2. 查询 public schema 下所有非扩展托管的用户表（涵盖业务表 + LangGraph PostgresSaver checkpoint 表）
    const { rows: tables } = await client.query<{ tablename: string }>(`
      SELECT c.relname AS tablename
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p')
        AND NOT EXISTS (
          SELECT 1
          FROM pg_depend d
          WHERE d.objid = c.oid
            AND d.deptype = 'e'
        )
      ORDER BY c.relname
    `);

    for (const { tablename } of tables) {
      await client.query(`DROP TABLE IF EXISTS public.${quoteIdent(tablename)} CASCADE`);
    }

    // 3. 清理残留的用户自定义枚举/序列（排除扩展对象）
    const { rows: sequences } = await client.query<{ seqname: string }>(`
      SELECT c.relname AS seqname
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind = 'S'
        AND NOT EXISTS (
          SELECT 1
          FROM pg_depend d
          WHERE d.objid = c.oid
            AND d.deptype = 'e'
        )
      ORDER BY c.relname
    `);

    for (const { seqname } of sequences) {
      await client.query(`DROP SEQUENCE IF EXISTS public.${quoteIdent(seqname)} CASCADE`);
    }

    const { rows: enums } = await client.query<{ typname: string }>(`
      SELECT t.typname
      FROM pg_type t
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'public'
        AND t.typtype = 'e'
        AND NOT EXISTS (
          SELECT 1
          FROM pg_depend d
          WHERE d.objid = t.oid
            AND d.deptype = 'e'
        )
      ORDER BY t.typname
    `);

    for (const { typname } of enums) {
      await client.query(`DROP TYPE IF EXISTS public.${quoteIdent(typname)} CASCADE`);
    }

    await client.query("COMMIT");

    console.log(
      `Reset completed. Dropped drizzle schema and ${tables.length} public table(s): ${
        tables.map((t) => t.tablename).join(", ") || "(none)"
      }`
    );
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
