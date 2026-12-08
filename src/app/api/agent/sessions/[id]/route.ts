import type { BaseMessage } from "@langchain/core/messages";
import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { hydrateCheckpointMessages } from "@/lib/chat/hydrate";
import type { CloudForgeUIMessage } from "@/lib/chat/types";
import { syncSessionPrState } from "@/lib/code-agent/pr-lifecycle";
import {
  clearAgentTaskActiveRun,
  deleteAgentTaskById,
  getAgentTaskById,
  updateAgentTaskStatus,
} from "@/lib/db";
import { getLangGraphCheckpointer } from "@/lib/db/checkpointer";
import { destroySandboxSession } from "@/lib/sandbox/registry";
import type { ChangedFileEntry } from "@/lib/sandbox/types";
import {
  cancelTriggerRunSafe,
  createRunReadPublicToken,
  getTriggerApiUrl,
  inspectTriggerRun,
} from "@/lib/trigger/server";
import {
  type AgentInterruptPayload,
  getUnifiedAgentGraph,
  normalizeInterruptPayload,
} from "@/lib/unified-agent/graph";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(_req: Request, context: RouteContext) {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json({ error: "请先使用 GitHub 登录" }, { status: 401 });
  }

  const { id } = await context.params;
  const threadId = id?.trim();
  if (!threadId) {
    return NextResponse.json({ error: "缺少会话 ID" }, { status: 400 });
  }

  const task = await getAgentTaskById(threadId);
  if (!task) {
    return NextResponse.json({ error: "会话不存在" }, { status: 404 });
  }

  if (task.user_id && task.user_id !== auth.user.id) {
    return NextResponse.json({ error: "无权访问该会话" }, { status: 403 });
  }

  let messages: CloudForgeUIMessage[] = [];
  let changedFiles: ChangedFileEntry[] = [];
  let diff = "";
  let pendingInterrupt: AgentInterruptPayload | null = null;
  let stateSandboxId = task.sandbox_id ?? "";
  let stateBaseBranch = task.base_branch ?? "";
  let stateWorkBranch = task.work_branch ?? "";

  try {
    const unifiedGraph = await getUnifiedAgentGraph();
    const snapshot = await unifiedGraph.getState({
      configurable: { thread_id: threadId },
    });

    const values = (snapshot?.values ?? {}) as Record<string, unknown>;
    if (Array.isArray(values.messages)) {
      messages = hydrateCheckpointMessages(
        values.messages as BaseMessage[],
        threadId
      );
    }
    if (Array.isArray(values.changedFiles)) {
      changedFiles = values.changedFiles as ChangedFileEntry[];
    }
    if (typeof values.diff === "string") {
      diff = values.diff;
    }
    if (typeof values.sandboxId === "string" && values.sandboxId) {
      stateSandboxId = values.sandboxId;
    }
    if (typeof values.baseBranch === "string" && values.baseBranch) {
      stateBaseBranch = values.baseBranch;
    }
    if (typeof values.workBranch === "string" && values.workBranch) {
      stateWorkBranch = values.workBranch;
    }

    const firstTask = snapshot?.tasks?.[0] as
      | { interrupts?: Array<{ value?: unknown }> }
      | undefined;
    const interruptVal = normalizeInterruptPayload(
      firstTask?.interrupts?.[0]?.value
    );
    if (interruptVal) {
      pendingInterrupt = interruptVal;
    }
  } catch (err) {
    console.error("[GET /api/agent/sessions/[id]] Failed to read LangGraph checkpoint:", err);
  }

  // 检查关联的 Trigger.dev 后台任务是否仍在运行；若活跃则签发临时只读 Token 供浏览器直连重连
  let activeRun: {
    runId: string;
    publicAccessToken: string;
    apiUrl: string;
    status: string;
  } | null = null;
  let effectiveStatus = task.status;
  let effectiveActiveRunId = task.active_run_id ?? null;

  // 若会话已关联 PR，打开会话时实时同步 GitHub PR 状态（merged / closed 时立即销毁对应沙箱）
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
    const inspected = await inspectTriggerRun(activeRunIdToInspect);
    if (inspected?.isActive) {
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

        // 裁剪检查点里本轮尚未完成的半成品 assistant 消息，避免与 Trigger.dev 流从 index 0 重放冲突
        const baseCount =
          typeof task.active_run_base_msg_count === "number" &&
          task.active_run_base_msg_count >= 0
            ? task.active_run_base_msg_count
            : messages.length;
        const baseMessages = messages.slice(0, baseCount);
        const pendingPrompt = task.active_run_user_prompt?.trim();
        if (pendingPrompt) {
          const isPlanCmd = pendingPrompt.startsWith("/plan ");
          baseMessages.push({
            id: `pending-user-${activeRunIdToInspect}`,
            role: "user",
            metadata: {
              threadId,
              ...(isPlanCmd ? { slashCommand: "plan" as const } : {}),
            },
            parts: [
              {
                type: "text",
                text: isPlanCmd ? pendingPrompt.slice(6).trim() : pendingPrompt,
              },
            ],
          });
        }
        messages = baseMessages;
        // 正在运行的任务由实时流决定新的 interrupt，不展示旧的挂起态
        pendingInterrupt = null;
      } catch {
        // 签发只读 token 失败时退回展示检查点快照
      }
    } else if (inspected) {
      // Run 已结束但数据库尚未清理（例如外部取消/超时/崩溃）：自动自愈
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
  }

  // 若后台无活跃 Run 且 PR 未终止，但 LangGraph 检查点中存在待处理中断，
  // 统一将数据库状态自愈为对应的 awaiting_* 状态，确保左侧会话列表与右侧详情页严格一致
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

  return NextResponse.json({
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
    pendingInterrupt,
    sandboxMeta,
    activeRun,
    prState: prSync.prState,
  });
}

export async function DELETE(_req: Request, context: RouteContext) {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json({ error: "请先使用 GitHub 登录" }, { status: 401 });
  }

  const { id } = await context.params;
  const threadId = id?.trim();
  if (!threadId) {
    return NextResponse.json({ error: "缺少会话 ID" }, { status: 400 });
  }

  const task = await getAgentTaskById(threadId);
  if (task && task.user_id && task.user_id !== auth.user.id) {
    return NextResponse.json({ error: "无权删除该会话" }, { status: 403 });
  }

  // 先取消该会话正在后台执行的 Trigger.dev Run
  if (task?.active_run_id) {
    await cancelTriggerRunSafe(task.active_run_id);
  }

  let sandboxId = task?.sandbox_id ?? null;

  // 若 DB 尚未落库 sandbox_id，则尝试从 LangGraph 检查点兜底读取
  if (!sandboxId) {
    try {
      const unifiedGraph = await getUnifiedAgentGraph();
      const snapshot = await unifiedGraph.getState({
        configurable: { thread_id: threadId },
      });
      const maybeId = (snapshot?.values as Record<string, unknown> | undefined)
        ?.sandboxId;
      if (typeof maybeId === "string" && maybeId.trim()) {
        sandboxId = maybeId.trim();
      }
    } catch {
      // 忽略读取检查点失败
    }
  }

  // 删除会话的同时立即销毁对应的 E2B 云端沙箱
  await destroySandboxSession(threadId, sandboxId);
  await deleteAgentTaskById(threadId);

  // 尝试清理 LangGraph 检查点记录（若底层 Checkpointer 支持 deleteThread）
  try {
    const checkpointer = (await getLangGraphCheckpointer()) as {
      deleteThread?: (tid: string) => Promise<void>;
    };
    if (typeof checkpointer.deleteThread === "function") {
      await checkpointer.deleteThread(threadId);
    }
  } catch {
    // 忽略检查点清理异常
  }

  return NextResponse.json({ ok: true, id: threadId });
}
