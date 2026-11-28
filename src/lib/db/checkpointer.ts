import { MemorySaver, type BaseCheckpointSaver } from "@langchain/langgraph";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { getPgPool, isDatabaseConfigured } from "@/lib/db/pool";

const globalForCheckpointer = globalThis as unknown as {
  __langgraphCheckpointerPromise?: Promise<BaseCheckpointSaver>;
  __langgraphCheckpointerMode?: "postgres" | "memory";
};

/**
 * 获取全局 LangGraph Checkpointer：
 * - 配置了 DATABASE_URL / POSTGRES_URL（Neon Postgres）时，使用 PostgresSaver 并自动建表，
 *   支持 Vercel Serverless 跨实例持久化多轮对话与 interrupt/resume 检查点。
 * - 未配置数据库时（本地快速调试或离线单测），平滑降级为 MemorySaver。
 */
export async function getLangGraphCheckpointer(): Promise<BaseCheckpointSaver> {
  const desiredMode = isDatabaseConfigured() ? "postgres" : "memory";

  if (
    globalForCheckpointer.__langgraphCheckpointerPromise &&
    globalForCheckpointer.__langgraphCheckpointerMode === desiredMode
  ) {
    return globalForCheckpointer.__langgraphCheckpointerPromise;
  }

  globalForCheckpointer.__langgraphCheckpointerMode = desiredMode;
  globalForCheckpointer.__langgraphCheckpointerPromise = (async () => {
    if (desiredMode === "postgres") {
      const pool = getPgPool();
      const saver = new PostgresSaver(pool);
      await saver.setup();
      return saver;
    }
    return new MemorySaver();
  })().catch((err) => {
    globalForCheckpointer.__langgraphCheckpointerPromise = undefined;
    throw err;
  });

  return globalForCheckpointer.__langgraphCheckpointerPromise;
}
