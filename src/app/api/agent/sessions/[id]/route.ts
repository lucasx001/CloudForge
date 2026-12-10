import { revalidateTag } from "next/cache";
import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { deleteAgentTaskById, getAgentTaskById } from "@/lib/db";
import { getLangGraphCheckpointer } from "@/lib/db/checkpointer";
import { destroySandboxSession } from "@/lib/sandbox/registry";
import { conversationCacheTag } from "@/lib/server/session-cache";
import { loadSessionDetailSnapshot } from "@/lib/server/workbench-data";
import { cancelTriggerRunSafe } from "@/lib/trigger/server";
import { getUnifiedAgentGraph } from "@/lib/unified-agent/graph";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function GET(req: Request, context: RouteContext) {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json({ error: "请先使用 GitHub 登录" }, { status: 401 });
  }

  const { id } = await context.params;
  const threadId = id?.trim();
  if (!threadId) {
    return NextResponse.json({ error: "缺少会话 ID" }, { status: 400 });
  }

  const url = new URL(req.url);
  const bypassCache = url.searchParams.get("fresh") === "1";

  const result = await loadSessionDetailSnapshot(threadId, auth, {
    bypassCache,
  });

  if (result.kind === "not_found") {
    return NextResponse.json({ error: "会话不存在" }, { status: 404 });
  }
  if (result.kind === "forbidden") {
    return NextResponse.json({ error: "无权访问该会话" }, { status: 403 });
  }

  return NextResponse.json(result.data);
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

  // 删除会话的同时立即销毁对应的 E2B 云端沙箱并清理服务端缓存
  revalidateTag(conversationCacheTag(threadId), { expire: 0 });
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
