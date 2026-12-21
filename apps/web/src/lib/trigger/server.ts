import { auth, runs, tasks } from "@trigger.dev/sdk";
import type { BaseMessage } from "@langchain/core/messages";
import { hydrateCheckpointMessages } from "@/lib/chat/hydrate";
import { listAgentSubagentsByThread } from "@cloudforge/db";
import { getUnifiedAgentGraph } from "@/lib/unified-agent/graph";
import {
  AGENT_TURN_TASK_ID,
  type AgentTurnTaskPayload,
  type cloudforgeAgentTurnTask,
} from "@/trigger/agent-turn";

function isTriggerConfigured(): boolean {
  return Boolean(process.env.TRIGGER_SECRET_KEY?.trim());
}

export function assertTriggerConfigured(): void {
  if (!isTriggerConfigured()) {
    throw new Error(
      "未配置 TRIGGER_SECRET_KEY。请在 Trigger.dev 创建项目并在环境变量中配置 TRIGGER_SECRET_KEY（以及 TRIGGER_PROJECT_REF）。"
    );
  }
}

export function getTriggerApiUrl(): string {
  return (
    process.env.TRIGGER_API_URL?.trim() ||
    process.env.NEXT_PUBLIC_TRIGGER_API_URL?.trim() ||
    "https://api.trigger.dev"
  );
}

/**
 * Trigger.dev Run 的三态生命周期判定：
 * - `active`：Run 尚未结束（排队中 / 执行中 / 等待中，含可恢复的中断态等）；
 * - `terminal`：Run 已确认结束（完成 / 失败 / 取消 / 已写入 finishedAt）；
 * - `unknown`：Trigger.dev 未配置或查询失败，无法判定 —— 调用方必须按「仍可能运行」保守处理，
 *   否则清账并重复派发同一 turn 会导致重复改文件、重复开 PR。
 */
export type TriggerRunLifecycle = "active" | "terminal" | "unknown";

export interface InspectedTriggerRun {
  runId: string;
  status: string;
  /** 唯一真值：调用方应优先依据 lifecycle 判断，其余布尔字段仅作展示辅助。 */
  lifecycle: TriggerRunLifecycle;
  /** === lifecycle === "active" */
  isActive: boolean;
  isFailed: boolean;
  isCancelled: boolean;
  isCompleted: boolean;
  errorMessage?: string;
}

export async function inspectTriggerRun(
  runId: string
): Promise<InspectedTriggerRun> {
  if (!isTriggerConfigured() || !runId.trim()) {
    return {
      runId,
      status: "",
      lifecycle: "unknown",
      isActive: false,
      isFailed: false,
      isCancelled: false,
      isCompleted: false,
    };
  }
  try {
    const run = await runs.retrieve(runId);
    const status = String(run.status ?? "");
    const isExpired = status === "EXPIRED";
    const isCompleted = Boolean(run.isCompleted) && !isExpired;
    const isCancelled = Boolean(run.isCancelled);
    const isFailed =
      Boolean(run.isFailed) ||
      isExpired ||
      status === "CRASHED" ||
      status === "SYSTEM_FAILURE" ||
      status === "TIMED_OUT";
    // 黑名单判定：只有确认已结束的 Run 才算终态，
    // 避免 INTERRUPTED / WAITING_TO_RESUME 等可恢复状态被白名单漏判为已结束。
    const isTerminal =
      isCompleted || isFailed || isCancelled || Boolean(run.finishedAt);
    const lifecycle: TriggerRunLifecycle = isTerminal ? "terminal" : "active";

    return {
      runId: run.id,
      status,
      lifecycle,
      isActive: lifecycle === "active",
      isFailed,
      isCancelled,
      isCompleted,
      errorMessage:
        run.error && typeof run.error.message === "string"
          ? run.error.message
          : undefined,
    };
  } catch (err) {
    // 查询失败时返回 unknown，调用方不得据此清账或重复派发
    console.error(
      "[inspectTriggerRun] 查询 Trigger.dev Run 状态失败:",
      err instanceof Error ? err.message : String(err)
    );
    return {
      runId,
      status: "",
      lifecycle: "unknown",
      isActive: false,
      isFailed: false,
      isCancelled: false,
      isCompleted: false,
    };
  }
}

export async function createRunReadPublicToken(
  runId: string
): Promise<string> {
  assertTriggerConfigured();
  return auth.createPublicToken({
    scopes: {
      read: {
        runs: [runId],
      },
    },
    expirationTime: "2h",
  });
}

export async function triggerAgentTurnRun(
  payload: AgentTurnTaskPayload
): Promise<{
  runId: string;
  publicAccessToken: string;
  apiUrl: string;
}> {
  assertTriggerConfigured();

  const handle = await tasks.trigger<typeof cloudforgeAgentTurnTask>(
    AGENT_TURN_TASK_ID,
    payload,
    {
      concurrencyKey: payload.threadId,
      tags: [`thread:${payload.threadId}`, `user:${payload.userId}`],
    },
    {
      publicAccessToken: {
        expirationTime: "2h",
      },
    }
  );

  const publicAccessToken =
    handle.publicAccessToken || (await createRunReadPublicToken(handle.id));

  return {
    runId: handle.id,
    publicAccessToken,
    apiUrl: getTriggerApiUrl(),
  };
}

export async function cancelTriggerRunSafe(runId: string): Promise<boolean> {
  if (!isTriggerConfigured() || !runId.trim()) return false;
  try {
    await runs.cancel(runId);
    return true;
  } catch {
    return false;
  }
}

/**
 * 读取指定会话在触发新一轮 Run 之前已经落库的 UI 消息数量，
 * 用于在任务运行中途刷新页面重连 Trigger.dev Realtime Stream 时精确防重。
 *
 * 返回值三态语义：
 * - `number`（含 `0`）：成功数出已落库消息条数；`0` 表示该会话确实还没有任何 checkpoint 消息（真空会话）；
 * - `null`：读取检查点失败，数量「未知」——调用方绝不可把 `null` 当作 `0` 处理
 *   （按 `0` 做 `messages.slice(0, 0)` 会把整段历史截断成空，运行中刷新页面会抹掉全部对话）。
 *
 * 与 `apps/web/src/lib/server/cached-queries.ts` 同源：hydrate 时一并传入
 * `listAgentSubagentsByThread(threadId)` 的子代理行，保证用于切片的下标与
 * 真实 hydrate 出来的 UI 消息列表完全对齐。
 */
export async function countHydratedMessagesForThread(
  threadId: string
): Promise<number | null> {
  try {
    const unifiedGraph = await getUnifiedAgentGraph();
    const [snapshot, subagents] = await Promise.all([
      unifiedGraph.getState({ configurable: { thread_id: threadId } }),
      listAgentSubagentsByThread(threadId).catch(() => []),
    ]);
    const values = (snapshot?.values ?? {}) as Record<string, unknown>;
    // 真空会话（还没有任何 checkpoint 消息）应返回 0，而不是 null
    if (!Array.isArray(values.messages)) return 0;
    return hydrateCheckpointMessages(
      values.messages as BaseMessage[],
      threadId,
      { subagents }
    ).length;
  } catch (err) {
    // 读取失败必须返回 null（未知），绝不能用 0 让下游把历史截断成空
    console.error(
      "[countHydratedMessagesForThread] 读取检查点消息数量失败:",
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}
