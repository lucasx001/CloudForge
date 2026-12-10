import { revalidateTag } from "next/cache";
import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import {
  clearAgentTaskActiveRun,
  getAgentTaskByActiveRunId,
  getAgentTaskById,
} from "@/lib/db";
import { conversationCacheTag } from "@/lib/server/session-cache";
import { cancelTriggerRunSafe } from "@/lib/trigger/server";

interface RouteContext {
  params: Promise<{ runId: string }>;
}

export async function POST(req: Request, context: RouteContext) {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json({ error: "请先使用 GitHub 登录" }, { status: 401 });
  }

  const { runId: rawRunId } = await context.params;
  const runId = rawRunId?.trim();
  if (!runId) {
    return NextResponse.json({ error: "缺少 runId" }, { status: 400 });
  }

  let bodyThreadId = "";
  try {
    const body = (await req.json()) as { threadId?: string };
    bodyThreadId = body.threadId?.trim() ?? "";
  } catch {
    // 允许空请求体
  }

  let task = await getAgentTaskByActiveRunId(runId);
  if (!task && bodyThreadId) {
    task = await getAgentTaskById(bodyThreadId);
  }

  if (!task) {
    return NextResponse.json({ error: "未找到关联的会话任务" }, { status: 404 });
  }

  if (task.user_id && task.user_id !== auth.user.id) {
    return NextResponse.json({ error: "无权取消该任务" }, { status: 403 });
  }

  if (task.active_run_id && task.active_run_id !== runId) {
    return NextResponse.json({ ok: true, runId, alreadyFinished: true });
  }

  await cancelTriggerRunSafe(runId);
  revalidateTag(conversationCacheTag(task.id), { expire: 0 });
  await clearAgentTaskActiveRun({
    id: task.id,
    expectedRunId: runId,
    status: "stopped",
  }).catch(() => {});

  return NextResponse.json({
    ok: true,
    runId,
    threadId: task.id,
  });
}
