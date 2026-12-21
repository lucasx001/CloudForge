import "server-only";
import {
  buildRepoContextSummary,
  type RepoContextIndex,
  type RepoContextSummary,
} from "@cloudforge/repo-context";
import type { BaseMessage } from "@langchain/core/messages";
import { cacheLife, cacheTag } from "next/cache";
import { hydrateCheckpointMessages } from "@/lib/chat/hydrate";
import type {
  CloudForgeUIMessage,
  ContextStatusData,
} from "@/lib/chat/types";
import {
  CompactionStateSchema,
  estimateEffectiveContextStatus,
} from "@/lib/unified-agent/compaction";
import { listAgentSubagentsByThread, listUserInstallations } from "@cloudforge/db";
import type { ChangedFileEntry } from "@cloudforge/sandbox/types";
import {
  conversationCacheTag,
  userInstallationsCacheTag,
} from "@/lib/server/session-cache";
import {
  type AgentInterruptPayload,
  getUnifiedAgentGraph,
  normalizeInterruptPayload,
} from "@/lib/unified-agent/graph";
import type { AuthMeResponse } from "@/lib/shared/session-types";

export interface HydratedCheckpointState {
  messages: CloudForgeUIMessage[];
  changedFiles: ChangedFileEntry[];
  diff: string;
  branchChangedFiles: ChangedFileEntry[];
  branchDiff: string;
  unpushedCommitCount: number;
  branchCommitCount: number;
  suggestedCommitMessage: string;
  pendingInterrupt: AgentInterruptPayload | null;
  sandboxId: string;
  baseBranch: string;
  workBranch: string;
  repoContext: RepoContextSummary | null;
  contextStatus: ContextStatusData | null;
}

/** 构造空快照（检查点尚未写入或读取失败时的最小合法状态） */
function createEmptyHydratedState(
  threadId: string
): HydratedCheckpointState {
  void threadId;
  return {
    messages: [],
    changedFiles: [],
    diff: "",
    branchChangedFiles: [],
    branchDiff: "",
    unpushedCommitCount: 0,
    branchCommitCount: 0,
    suggestedCommitMessage: "",
    pendingInterrupt: null,
    sandboxId: "",
    baseBranch: "",
    workBranch: "",
    repoContext: null,
    contextStatus: null,
  };
}

/**
 * 直读 LangGraph Checkpoint 并反序列化消息（不带 `"use cache"`）。
 * 读取失败会抛错，由调用方决定降级，绝不能把失败结果写进缓存。
 */
export async function readHydratedCheckpointDirect(
  threadId: string
): Promise<HydratedCheckpointState> {
  const result: HydratedCheckpointState = createEmptyHydratedState(threadId);

  try {
    const unifiedGraph = await getUnifiedAgentGraph();
    const [snapshot, subagents] = await Promise.all([
      unifiedGraph.getState({
        configurable: { thread_id: threadId },
      }),
      listAgentSubagentsByThread(threadId).catch(() => []),
    ]);

    if (!snapshot) return result;

    const values = (snapshot.values ?? {}) as Record<string, unknown>;
    if (Array.isArray(values.messages)) {
      const rawMessages = values.messages as BaseMessage[];
      result.messages = hydrateCheckpointMessages(rawMessages, threadId, {
        subagents,
      });

      if (rawMessages.length > 0) {
        const parsedCompaction = CompactionStateSchema.safeParse(
          values.compaction
        );
        const activeModel =
          typeof values.activeModel === "string" && values.activeModel.trim()
            ? values.activeModel.trim()
            : undefined;
        result.contextStatus = estimateEffectiveContextStatus({
          messages: rawMessages,
          compaction: parsedCompaction.success ? parsedCompaction.data : null,
          modelId: activeModel,
        });
      }
    }
    if (Array.isArray(values.changedFiles)) {
      result.changedFiles = values.changedFiles as ChangedFileEntry[];
    }
    if (typeof values.diff === "string") {
      result.diff = values.diff;
    }
    if (Array.isArray(values.branchChangedFiles)) {
      result.branchChangedFiles =
        values.branchChangedFiles as ChangedFileEntry[];
    }
    if (typeof values.branchDiff === "string") {
      result.branchDiff = values.branchDiff;
    }
    if (typeof values.unpushedCommitCount === "number") {
      result.unpushedCommitCount = Math.max(0, values.unpushedCommitCount);
    }
    if (typeof values.branchCommitCount === "number") {
      result.branchCommitCount = Math.max(0, values.branchCommitCount);
    }
    if (typeof values.suggestedCommitMessage === "string") {
      result.suggestedCommitMessage = values.suggestedCommitMessage;
    }
    // 兼容旧版检查点：尚未记录 branchChangedFiles / branchDiff 时，用未提交本地变更兜底
    if (
      result.branchChangedFiles.length === 0 &&
      !result.branchDiff.trim() &&
      (result.changedFiles.length > 0 || result.diff.trim())
    ) {
      result.branchChangedFiles = result.changedFiles;
      result.branchDiff = result.diff;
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
    if (
      values.repoContext &&
      typeof values.repoContext === "object" &&
      !Array.isArray(values.repoContext)
    ) {
      const loadedSkills = Array.isArray(values.loadedSkillNames)
        ? values.loadedSkillNames.filter(
            (name): name is string => typeof name === "string"
          )
        : [];
      const injectedPaths = Array.isArray(values.injectedInstructionPaths)
        ? values.injectedInstructionPaths.filter(
            (p): p is string => typeof p === "string"
          )
        : [];
      result.repoContext = buildRepoContextSummary(
        values.repoContext as RepoContextIndex,
        loadedSkills,
        injectedPaths
      );
    }

    const firstTask = snapshot.tasks?.[0] as
      | { interrupts?: Array<{ value?: unknown }> }
      | undefined;
    const interruptVal = normalizeInterruptPayload(
      firstTask?.interrupts?.[0]?.value
    );
    if (interruptVal) {
      // 若用户已通过侧边栏直接 Commit / Push / 创建 PR 清空了待提交改动，则忽略检查点中过期的 publish_pr 中断
      if (
        interruptVal.kind === "publish_pr" &&
        result.changedFiles.length === 0 &&
        !result.diff.trim()
      ) {
        result.pendingInterrupt = null;
      } else {
        result.pendingInterrupt = interruptVal;
      }
    }
  } catch (err) {
    console.error(
      "[readHydratedCheckpointDirect] Failed to read LangGraph checkpoint:",
      err
    );
    // 读取失败必须上抛：调用方可降级为空快照，但绝不能把失败结果固化进 `"use cache"`
    throw err;
  }

  return result;
}

/**
 * 非缓存路径的对外包装：读取失败时降级为空快照，不写任何缓存。
 */
export async function readHydratedCheckpointSafe(
  threadId: string
): Promise<HydratedCheckpointState> {
  try {
    return await readHydratedCheckpointDirect(threadId);
  } catch {
    // 非缓存路径：读取失败时降级为空快照，不写任何缓存
    return createEmptyHydratedState(threadId);
  }
}

/**
 * 使用 Next.js 16 原生 `"use cache"` 缓存已稳定会话的 LangGraph Checkpoint 读取与消息反序列化：
 * - 参数 `(threadId, taskUpdatedAt, taskStatus)` 自动参与 Next.js 缓存键生成；
 * - 即使 Trigger.dev 独立 Worker 进程更新了 Neon 数据库，`taskUpdatedAt` 变化也会自动穿透缓存，100% 避免脏读；
 * - 同时绑定 `cacheTag("conversation:<threadId>")`，支持 Server Action `updateTag` / Route Handler `revalidateTag` 主动失效；
 * - 严格不访问 `cookies()` / `headers()`，且参数仅包含无敏感信息的主键与版本号，符合 Cache Components 安全规范；
 * - 内部直连 `readHydratedCheckpointDirect`（失败会抛错），因此一次读取抖动不会被 `"use cache"` 固化成「历史对话为空」。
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
