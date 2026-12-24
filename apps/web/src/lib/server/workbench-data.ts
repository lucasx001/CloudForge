import { headers } from "next/headers";
import { cache } from "react";
import {
  type AuthenticatedContext,
  getAuthenticatedUser,
} from "@/lib/auth/session";
import {
  inferPrStateFromTaskStatus,
  syncSessionPrState,
} from "@/lib/code-agent/pr-lifecycle";
import {
  type AgentTaskRow,
  clearAgentTaskActiveRun,
  getAgentTaskById,
  isDatabaseConfigured,
  listRecentAgentTasks,
  updateAgentTaskStatus,
} from "@cloudforge/db";
import {
  getAppUrl,
  getGitHubAppConfig,
  getGitHubAppInstallUrl,
  getGitHubAppMissingVars,
} from "@/lib/github-app/client";
import {
  getCachedHydratedCheckpoint,
  getCachedUserInstallations,
  readHydratedCheckpointSafe,
} from "@/lib/server/cached-queries";
import type { SessionDetailSnapshot } from "@/lib/server/session-cache";
import { checkAgentTaskOwnership } from "@/lib/server/task-ownership";
import {
  createRunReadPublicToken,
  getTriggerApiUrl,
  inspectTriggerRun,
} from "@/lib/trigger/server";
import type { AuthMeResponse, SessionItem } from "@/lib/shared/session-types";

/** 仍处于「运行态」的 status 集合：无活跃 Run 且超过安全时间窗时需要自愈收敛 */
const STUCK_RUNNING_STATUSES = new Set(["running", "initializing", "cloning"]);

export function serializeAgentTaskRow(row: AgentTaskRow): SessionItem {
  return {
    id: row.id,
    repoFullName: row.repo_full_name,
    baseBranch: row.base_branch,
    workBranch: row.work_branch,
    sandboxId: row.sandbox_id,
    taskPrompt: row.task_prompt,
    status: row.status,
    activeRunId: row.active_run_id ?? null,
    prUrl: row.pr_url,
    prNumber: row.pr_number,
    prState: inferPrStateFromTaskStatus(row.status, row.pr_number),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 单次请求内去重认证查询（server-cache-react）：
 * 在 layout.tsx、page.tsx、generateMetadata 之间共享同一次 DB 会话校验。
 */
export const getCachedAuthenticatedUser = cache(
  async (): Promise<AuthenticatedContext | null> => {
    if (!isDatabaseConfigured()) return null;
    return getAuthenticatedUser();
  }
);

/**
 * 单次请求内去重任务记录查询（供 page.tsx 与 generateMetadata 共享，零重复 DB 查询）。
 */
export const getCachedAgentTaskById = cache(
  async (threadId: string): Promise<AgentTaskRow | null> => {
    const trimmed = threadId.trim();
    if (!trimmed || !isDatabaseConfigured()) return null;
    return getAgentTaskById(trimmed);
  }
);

async function resolveRequestOrigin(
  originHint?: string
): Promise<string | undefined> {
  if (originHint) return originHint;
  const hdrs = await headers();
  const host = hdrs.get("x-forwarded-host") ?? hdrs.get("host");
  if (!host) return undefined;
  const proto =
    hdrs.get("x-forwarded-proto") ??
    (host.startsWith("localhost") || host.startsWith("127.0.0.1")
      ? "http"
      : "https");
  return `${proto}://${host}`;
}

export interface WorkbenchBootstrapData {
  authState: AuthMeResponse;
  sessions: SessionItem[];
}

/**
 * 服务端并行组装工作台首屏数据（async-parallel + `"use cache"` + server-serialization）：
 * - 用户安装列表命中 Next.js `"use cache"`（`user-installations:<userId>`）；
 * - 会话列表保持实时查询本地 Neon PostgreSQL，不阻塞在外部 GitHub REST API 上。
 */
export const getWorkbenchBootstrapData = cache(
  async (originHint?: string): Promise<WorkbenchBootstrapData> => {
    const origin = await resolveRequestOrigin(originHint);
    const config = getGitHubAppConfig(origin);
    const dbConfigured = isDatabaseConfigured();
    const missingVars = [
      ...(dbConfigured ? [] : ["DATABASE_URL"]),
      ...getGitHubAppMissingVars(),
    ];
    const appUrl = getAppUrl(origin);

    const auth = dbConfigured ? await getCachedAuthenticatedUser() : null;

    if (!auth) {
      return {
        authState: {
          configured:
            Boolean(config) && dbConfigured && missingVars.length === 0,
          dbConfigured,
          missingVars,
          appUrl,
          callbackUrl: `${appUrl}/api/auth/github/callback`,
          webhookUrl: `${appUrl}/api/github/webhook`,
          appSlug: config?.appSlug ?? null,
          installUrl: getGitHubAppInstallUrl(config?.appSlug),
          user: null,
          installations: [],
        },
        sessions: [],
      };
    }

    const [installations, tasks] = await Promise.all([
      getCachedUserInstallations(auth.user.id),
      listRecentAgentTasks(auth.user.id, 30),
    ]);

    return {
      authState: {
        configured: Boolean(config) && dbConfigured && missingVars.length === 0,
        dbConfigured,
        missingVars,
        appUrl,
        callbackUrl: `${appUrl}/api/auth/github/callback`,
        webhookUrl: `${appUrl}/api/github/webhook`,
        appSlug: config?.appSlug ?? null,
        installUrl: getGitHubAppInstallUrl(config?.appSlug),
        user: auth.user,
        installations,
      },
      sessions: tasks.map(serializeAgentTaskRow),
    };
  }
);

export type LoadSessionDetailResult =
  | { kind: "ok"; data: SessionDetailSnapshot }
  | { kind: "not_found" }
  | { kind: "forbidden" };

/**
 * 共享服务端会话详情加载器（同时服务于 RSC `conversations/[threadId]/page.tsx`、Server Action 与 API Route）：
 * 1. 先查 `agent_tasks` 做权限校验并获取最新 authoritative 版本号 `(updated_at, status, active_run_id)`；
 * 2. 对非运行中的稳定会话，走 Next.js 16 原生 `"use cache"` 函数 `getCachedHydratedCheckpoint(threadId, updated_at, status)`，
 *    自动复用已反序列化的 LangGraph Checkpoint 与消息列表；
 * 3. 对活跃运行中或强制刷新的会话直读最新 Checkpoint，并与 Trigger.dev Run 检查并发执行，消除串行瀑布。
 */
export async function loadSessionDetailSnapshot(
  rawThreadId: string,
  auth: AuthenticatedContext,
  options?: { bypassCache?: boolean }
): Promise<LoadSessionDetailResult> {
  const threadId = rawThreadId.trim();
  if (!threadId) {
    return { kind: "not_found" };
  }

  const task = await getCachedAgentTaskById(threadId);
  if (!task) {
    return { kind: "not_found" };
  }

  // fail-closed 归属校验：`agent_tasks.user_id` 可空，NULL 时同样拒绝访问
  const access = checkAgentTaskOwnership(task, auth.user.id);
  if (!access.ok) {
    return { kind: access.status === 404 ? "not_found" : "forbidden" };
  }

  const isSettledTask =
    !task.active_run_id &&
    task.status !== "running" &&
    task.status !== "initializing" &&
    task.status !== "cloning";

  const checkpointPromise =
    isSettledTask && !options?.bypassCache
      ? getCachedHydratedCheckpoint(threadId, task.updated_at, task.status).catch(
          () => readHydratedCheckpointSafe(threadId)
        )
      : readHydratedCheckpointSafe(threadId);

  const runInspectPromise = task.active_run_id
    ? inspectTriggerRun(task.active_run_id)
    : Promise.resolve(null);

  const [checkpointState, inspected] = await Promise.all([
    checkpointPromise,
    runInspectPromise,
  ]);

  let messages = checkpointState.messages;
  const changedFiles = checkpointState.changedFiles;
  const diff = checkpointState.diff;
  const branchChangedFiles = checkpointState.branchChangedFiles;
  const branchDiff = checkpointState.branchDiff;
  const unpushedCommitCount = checkpointState.unpushedCommitCount;
  const branchCommitCount = checkpointState.branchCommitCount;
  const suggestedCommitMessage = checkpointState.suggestedCommitMessage;
  let pendingInterrupt = checkpointState.pendingInterrupt;
  let stateSandboxId = checkpointState.sandboxId || task.sandbox_id || "";
  const stateBaseBranch = checkpointState.baseBranch || task.base_branch || "";
  const stateWorkBranch = checkpointState.workBranch || task.work_branch || "";

  let activeRun: SessionDetailSnapshot["activeRun"] = null;
  let effectiveStatus = task.status;
  let effectiveActiveRunId = task.active_run_id ?? null;

  // 若会话已关联 PR，实时同步 GitHub PR 状态（merged / closed 时立即销毁对应沙箱）
  const prSync = await syncSessionPrState({
    task,
    userId: auth.user.id,
    userAccessToken: auth.userAccessToken,
    sandboxIdHint: stateSandboxId || null,
  });

  if (prSync.prState === "merged" || prSync.prState === "closed") {
    effectiveStatus = prSync.updatedStatus;
    effectiveActiveRunId = null;
    stateSandboxId = "";
    pendingInterrupt = null;
  } else if (prSync.updatedStatus !== task.status) {
    effectiveStatus = prSync.updatedStatus;
  }

  if (effectiveActiveRunId) {
    const activeRunIdToInspect = effectiveActiveRunId;
    if (inspected?.lifecycle === "active") {
      try {
        const publicAccessToken = await createRunReadPublicToken(
          activeRunIdToInspect
        );
        activeRun = {
          runId: activeRunIdToInspect,
          publicAccessToken,
          apiUrl: getTriggerApiUrl(),
          status: inspected.status,
        };
        effectiveStatus = "running";

        const recordedBaseCount = task.active_run_base_msg_count;
        // base_msg_count 为 0 / null / 缺失都表示「未知」，此时不截断（回退完整历史），
        // 绝不能 slice(0, 0) 把用户的历史对话整段抹掉。
        const baseCount =
          typeof recordedBaseCount === "number" && recordedBaseCount > 0
            ? Math.min(recordedBaseCount, messages.length)
            : messages.length;
        const baseMessages = messages.slice(0, baseCount);
        const pendingPrompt = task.active_run_user_prompt?.trim();
        if (pendingPrompt) {
          const isPlanCmd = pendingPrompt.startsWith("/plan ");
          const isSubagentCmd = pendingPrompt.startsWith("/subagent ");
          const isCompactCmd =
            pendingPrompt === "/compact" || pendingPrompt.startsWith("/compact ");
          const slashCommand = isPlanCmd
            ? ("plan" as const)
            : isSubagentCmd
              ? ("subagent" as const)
              : isCompactCmd
                ? ("compact" as const)
                : undefined;
          const displayText = isPlanCmd
            ? pendingPrompt.slice(6).trim()
            : isSubagentCmd
              ? pendingPrompt.slice(10).trim()
              : isCompactCmd
                ? pendingPrompt.slice(8).trim()
                : pendingPrompt;
          baseMessages.push({
            id: `pending-user-${activeRunIdToInspect}`,
            role: "user",
            metadata: {
              threadId,
              ...(slashCommand ? { slashCommand } : {}),
            },
            parts: displayText ? [{ type: "text", text: displayText }] : [],
          });
        }
        messages = baseMessages;
        pendingInterrupt = null;
      } catch {
        // 签发只读 token 失败时退回展示检查点快照
      }
    } else if (inspected?.lifecycle === "terminal") {
      effectiveActiveRunId = null;
      if (effectiveStatus === "running") {
        effectiveStatus = pendingInterrupt
          ? pendingInterrupt.kind === "clarification"
            ? "awaiting_clarification"
            : pendingInterrupt.kind === "plan_review"
              ? "awaiting_plan_review"
              : "awaiting_approval"
          : inspected.isCancelled
            ? "stopped"
            : inspected.isFailed
              ? "failed"
              : prSync.prState === "open"
                ? "pr_open"
                : "ready";
      }
      await clearAgentTaskActiveRun({
        id: threadId,
        expectedRunId: activeRunIdToInspect,
        status: effectiveStatus,
      }).catch(() => {});
    }
    // 其余情况即 inspected?.lifecycle === "unknown"：Trigger.dev 状态未知时保守处理，
    // 不清账、不改 status、不签发 token，避免重复派发，effectiveActiveRunId 维持原值。
  }

  // worker 早于 ui-stream 写出终态就崩掉时，active_run_id 已被清空但 status 仍停留在运行态，
  // 会让左侧徽章永久显示「运行中」、前端每 5 秒无限轮询、服务端缓存永不命中。
  // 这里在「无活跃 Run + status 仍在运行态 + 该行已超过安全时间窗」时收敛 status。
  if (
    !effectiveActiveRunId &&
    STUCK_RUNNING_STATUSES.has(effectiveStatus) &&
    Date.now() - task.updated_at > 2 * 60 * 1000
  ) {
    effectiveStatus = pendingInterrupt
      ? pendingInterrupt.kind === "clarification"
        ? "awaiting_clarification"
        : pendingInterrupt.kind === "plan_review"
          ? "awaiting_plan_review"
          : "awaiting_approval"
      : prSync.prState === "open"
        ? "pr_open"
        : "ready";
    await updateAgentTaskStatus({
      id: threadId,
      status: effectiveStatus,
    }).catch(() => {});
  }

  if (
    !activeRun &&
    pendingInterrupt &&
    prSync.prState !== "merged" &&
    prSync.prState !== "closed"
  ) {
    const expectedInterruptStatus =
      pendingInterrupt.kind === "clarification"
        ? "awaiting_clarification"
        : pendingInterrupt.kind === "plan_review"
          ? "awaiting_plan_review"
          : "awaiting_approval";
    if (effectiveStatus !== expectedInterruptStatus) {
      effectiveStatus = expectedInterruptStatus;
      await updateAgentTaskStatus({
        id: threadId,
        status: effectiveStatus,
      }).catch(() => {});
    }
  }

  const sandboxMeta =
    stateSandboxId && stateWorkBranch
      ? {
          sandboxId: stateSandboxId,
          repoFullName: task.repo_full_name,
          baseBranch: stateBaseBranch || "main",
          workBranch: stateWorkBranch,
        }
      : null;

  return {
    kind: "ok",
    data: {
      session: {
        id: task.id,
        repoFullName: task.repo_full_name,
        baseBranch: stateBaseBranch || task.base_branch,
        workBranch: stateWorkBranch || task.work_branch,
        sandboxId:
          prSync.prState === "merged" || prSync.prState === "closed"
            ? null
            : stateSandboxId || task.sandbox_id,
        taskPrompt: task.task_prompt,
        status: effectiveStatus,
        activeRunId: effectiveActiveRunId,
        prUrl: prSync.prUrl ?? task.pr_url,
        prNumber: prSync.prNumber ?? task.pr_number,
        prState: prSync.prState,
        createdAt: task.created_at,
        updatedAt: task.updated_at,
      },
      messages,
      changedFiles,
      diff,
      branchChangedFiles,
      branchDiff,
      unpushedCommitCount,
      branchCommitCount,
      suggestedCommitMessage,
      pendingInterrupt,
      sandboxMeta,
      activeRun,
      prState: prSync.prState,
      repoContext: checkpointState.repoContext ?? null,
      contextStatus: checkpointState.contextStatus ?? null,
    },
  };
}
