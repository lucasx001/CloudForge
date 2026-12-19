import { auth, runs, tasks } from "@trigger.dev/sdk";
import type { BaseMessage } from "@langchain/core/messages";
import { hydrateCheckpointMessages } from "@/lib/chat/hydrate";
import { getUnifiedAgentGraph } from "@/lib/unified-agent/graph";
import {
  AGENT_TURN_TASK_ID,
  type AgentTurnTaskPayload,
  type cloudforgeAgentTurnTask,
} from "@/trigger/agent-turn";

const ACTIVE_RUN_STATUSES = new Set([
  "PENDING",
  "PENDING_VERSION",
  "WAITING_FOR_DEPLOY",
  "QUEUED",
  "DEQUEUED",
  "EXECUTING",
  "PENDING_EXECUTING",
  "EXECUTING_WITH_WAITPOINTS",
  "WAITING",
  "WAITING_TO_RESUME",
  "DELAYED",
  "REATTEMPTING",
  "RETRYING_AFTER_FAILURE",
  "FROZEN",
]);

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

export interface InspectedTriggerRun {
  runId: string;
  status: string;
  isActive: boolean;
  isFailed: boolean;
  isCancelled: boolean;
  isCompleted: boolean;
  errorMessage?: string;
}

export async function inspectTriggerRun(
  runId: string
): Promise<InspectedTriggerRun | null> {
  if (!isTriggerConfigured() || !runId.trim()) return null;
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
    const isTerminal =
      isCompleted || isFailed || isCancelled || Boolean(run.finishedAt);
    const isActive =
      !isTerminal &&
      (Boolean(run.isQueued) ||
        Boolean(run.isExecuting) ||
        Boolean(run.isWaiting) ||
        ACTIVE_RUN_STATUSES.has(status));

    return {
      runId: run.id,
      status,
      isActive,
      isFailed,
      isCancelled,
      isCompleted,
      errorMessage:
        run.error && typeof run.error.message === "string"
          ? run.error.message
          : undefined,
    };
  } catch {
    return null;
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
 */
export async function countHydratedMessagesForThread(
  threadId: string
): Promise<number> {
  try {
    const unifiedGraph = await getUnifiedAgentGraph();
    const snapshot = await unifiedGraph.getState({
      configurable: { thread_id: threadId },
    });
    const values = (snapshot?.values ?? {}) as Record<string, unknown>;
    if (!Array.isArray(values.messages)) return 0;
    return hydrateCheckpointMessages(
      values.messages as BaseMessage[],
      threadId
    ).length;
  } catch {
    return 0;
  }
}
