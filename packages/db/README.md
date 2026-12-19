# @cloudforge/db

CloudForge 共享数据库层工作区包，集中管理 Neon PostgreSQL 连接池、Drizzle ORM Schema 与迁移、LangGraph Checkpointer 以及业务数据访问函数。

## 导出入口

| 入口 | 说明 |
| --- | --- |
| `@cloudforge/db` | 全部业务查询/写入函数、Row 类型、`isDatabaseConfigured`、`getLangGraphCheckpointer` 以及表对象（`agentAttachments`、`agentSubagents`、`r2BucketQuotas`、`repoEnvSnapshots`） |
| `@cloudforge/db/schema` | Drizzle ORM 表定义、`schema` 聚合对象及 `$inferSelect` / `$inferInsert` 类型 |
| `@cloudforge/db/drizzle` | `getDrizzleDb()` 与 `AppDb` 类型（与 `PostgresSaver` 共享同一个 `pg.Pool`） |
| `@cloudforge/db/pool` | `getPgPool()`、`isDatabaseConfigured()`、`withPgRetry()` |
| `@cloudforge/db/checkpointer` | `getLangGraphCheckpointer()`（配置 `DATABASE_URL` 时使用 `PostgresSaver`，否则降级为 `MemorySaver`） |

## 常用命令

以下命令在仓库根目录通过 `--filter @cloudforge/db` 或在 `packages/db/` 目录下执行：

```bash
bun run typecheck       # TypeScript 类型检查
bun run db:generate     # 根据 src/schema.ts 生成迁移 SQL 到 drizzle/
bun run db:migrate      # 执行 drizzle/ 中的迁移至 PostgreSQL
bun run db:push         # 将 src/schema.ts 直接推送至 PostgreSQL
bun run db:studio       # 启动 Drizzle Studio 可视化界面
```

## 环境变量

`drizzle.config.ts` 在未设置 `DATABASE_URL` 时，会按顺序加载第一个存在的环境文件：

1. `.env.local`
2. `../../apps/web/.env.local`
3. `../../.env.local`
4. `.env`
5. `../../apps/web/.env`
6. `../../.env`
