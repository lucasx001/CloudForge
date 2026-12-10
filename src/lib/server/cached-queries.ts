import "server-only";
import type { BaseMessage } from "@langchain/core/messages";
import { cacheLife, cacheTag } from "next/cache";
import { hydrateCheckpointMessages } from "@/lib/chat/hydrate";
import type { CloudForgeUIMessage } from "@/lib/chat/types";
import { listUserInstallations } from "@/lib/db";
import type { ChangedFileEntry } from "@/lib/sandbox/types";
import {
  conversationCacheTag,
  userInstallationsCacheTag,
} from "@/lib/server/session-cache";
import {
  type AgentInterruptPayload,
  getUnifiedAgentGraph,
  normalizeInterruptPayload,
} from "@/lib/unified-agent/graph";
import type { AuthMeResponse } from "@/stores/types";

export interface HydratedCheckpointState {
  messages: CloudForgeUIMessage[];
  changedFiles: ChangedFileEntry[];
  diff: string;
  pendingInterrupt: AgentInterruptPayload | null;
  sandboxId: string;
  baseBranch: string;
  workBranch: string;
}

export async function readHydratedCheckpointDirect(
  threadId: string
): Promise<HydratedCheckpointState> {
  const result: HydratedCheckpointState = {
    messages: [],
    changedFiles: [],
    diff: "",
    pendingInterrupt: null,
    sandboxId: "",
    baseBranch: "",
    workBranch: "",
  };

  try {
    const unifiedGraph = await getUnifiedAgentGraph();
    const snapshot = await unifiedGraph.getState({
      configurable: { thread_id: threadId },
    });

    if (!snapshot) return result;

    const values = (snapshot.values ?? {}) as Record<string, unknown>;
    if (Array.isArray(values.messages)) {
      result.messages = hydrateCheckpointMessages(
        values.messages as BaseMessage[],
        threadId
      );
    }
    if (Array.isArray(values.changedFiles)) {
      result.changedFiles = values.changedFiles as ChangedFileEntry[];
    }
    if (typeof values.diff === "string") {
      result.diff = values.diff;
    }
    if (typeof values.sandboxId === "string" && values.sandboxId) {
      result.sandboxId = values.sandboxId;
    }
    if (typeof values.baseBranch === "string" && values.baseBranch) {
      result.baseBranch = values.baseBranch;
    }
    if (typeof values.workBranch === "string" && values.workBranch) {
      result.workBranch = values.workBranch;
    }

    const firstTask = snapshot.tasks?.[0] as
      | { interrupts?: Array<{ value?: unknown }> }
      | undefined;
    const interruptVal = normalizeInterruptPayload(
      firstTask?.interrupts?.[0]?.value
    );
    if (interruptVal) {
      result.pendingInterrupt = interruptVal;
    }
  } catch (err) {
    console.error(
      "[readHydratedCheckpointDirect] Failed to read LangGraph checkpoint:",
      err
    );
  }

  return result;
}

/**
 * 使用 Next.js 16 原生 `"use cache"` 缓存已稳定会话的 LangGraph Checkpoint 读取与消息反序列化：
 * - 参数 `(threadId, taskUpdatedAt, taskStatus)` 自动参与 Next.js 缓存键生成；
 * - 即使 Trigger.dev 独立 Worker 进程更新了 Neon 数据库，`taskUpdatedAt` 变化也会自动穿透缓存，100% 避免脏读；
 * - 同时绑定 `cacheTag("conversation:<threadId>")`，支持 Server Action `updateTag` / Route Handler `revalidateTag` 主动失效；
 * - 严格不访问 `cookies()` / `headers()`，且参数仅包含无敏感信息的主键与版本号，符合 Cache Components 安全规范。
 */
export async function getCachedHydratedCheckpoint(
  threadId: string,
  taskUpdatedAt: number,
  taskStatus: string
): Promise<HydratedCheckpointState> {
  "use cache";
  cacheTag(conversationCacheTag(threadId));
  cacheLife({
    stale: 60,
    revalidate: 300,
    expire: 3600,
  });

  // 显式引用版本号参数，确保静态分析与闭包捕获将其纳入缓存键
  void taskUpdatedAt;
  void taskStatus;

  return readHydratedCheckpointDirect(threadId);
}

/**
 * 使用 Next.js 16 原生 `"use cache"` 缓存用户的 GitHub App 安装列表：
 * - 权限校验在调用方完成，此处仅按 `userId` 缓存最小序列化字段；
 * - 授权回调与 GitHub Webhook 触发 `revalidateTag("user-installations:<userId>")` 及时刷新。
 */
export async function getCachedUserInstallations(
  userId: string
): Promise<AuthMeResponse["installations"]> {
  "use cache";
  cacheTag(userInstallationsCacheTag(userId));
  cacheLife({
    stale: 60,
    revalidate: 300,
    expire: 1800,
  });

  const installations = await listUserInstallations(userId);
  return installations.map((inst) => ({
    installationId: inst.installation_id,
    accountLogin: inst.account_login,
    accountType: inst.account_type,
    accountAvatarUrl: inst.account_avatar_url,
    repositorySelection: inst.repository_selection,
  }));
}
