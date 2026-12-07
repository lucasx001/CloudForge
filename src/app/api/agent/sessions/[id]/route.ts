import type { BaseMessage } from "@langchain/core/messages";
import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { hydrateCheckpointMessages } from "@/lib/chat/hydrate";
import { deleteAgentTaskById, getAgentTaskById } from "@/lib/db";
import { getLangGraphCheckpointer } from "@/lib/db/checkpointer";
import { destroySandboxSession } from "@/lib/sandbox/registry";
import type { ChangedFileEntry } from "@/lib/sandbox/types";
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

  let messages: ReturnType<typeof hydrateCheckpointMessages> = [];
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
  } catch {
    // 忽略读取检查点异常，仍返回基础会话元数据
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
      sandboxId: stateSandboxId || task.sandbox_id,
      taskPrompt: task.task_prompt,
      status: task.status,
      prUrl: task.pr_url,
      prNumber: task.pr_number,
      createdAt: task.created_at,
      updatedAt: task.updated_at,
    },
    messages,
    changedFiles,
    diff,
    pendingInterrupt,
    sandboxMeta,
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
