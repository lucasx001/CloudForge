import type { BaseMessage } from "@langchain/core/messages";
import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import {
  hydrateCheckpointMessages,
  subagentRowToCardData,
} from "@/lib/chat/hydrate";
import type {
  SubagentCardData,
  SubagentDetailResponse,
} from "@/lib/chat/types";
import { getAgentSubagentById, getAgentTaskById } from "@cloudforge/db";
import { checkAgentTaskOwnership } from "@/lib/server/task-ownership";
import {
  buildSubagentThreadId,
  getSubagentGraph,
} from "@/lib/unified-agent/subagent-graph";

export async function GET(
  _req: Request,
  context: { params: Promise<{ id: string; subagentId: string }> }
) {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json({ error: "未登录" }, { status: 401 });
  }

  const { id, subagentId } = await context.params;

  let threadId: string;
  let normalizedSubId: string;
  try {
    threadId = decodeURIComponent(id || "").trim();
    normalizedSubId = decodeURIComponent(subagentId || "").trim();
  } catch {
    // 畸形 % 编码会抛 URIError，不能让它冒泡成 500
    return NextResponse.json(
      { error: "会话或子任务 ID 的 URL 编码格式非法" },
      { status: 400 }
    );
  }

  if (!threadId || !normalizedSubId) {
    return NextResponse.json({ error: "缺少合法的会话或子任务 ID" }, { status: 400 });
  }

  const task = await getAgentTaskById(threadId);

  // fail-closed：agent_tasks.user_id 可空（用户删除后外键置空），缺失时一律视为无权访问
  const access = checkAgentTaskOwnership(task, auth.user.id, {
    forbidden: "无权访问该会话",
  });
  if (!access.ok) {
    return NextResponse.json(
      { error: access.error },
      { status: access.status }
    );
  }
  if (!task) {
    // 仅为 TypeScript 类型收窄，正常不可达（task 为空时上面的归属守卫已返回 404）
    return NextResponse.json({ error: "会话不存在" }, { status: 404 });
  }

  const subThreadId = buildSubagentThreadId(threadId, normalizedSubId);
  const subGraph = await getSubagentGraph();

  const [row, snapshot] = await Promise.all([
    getAgentSubagentById(threadId, normalizedSubId),
    subGraph
      .getState({ configurable: { thread_id: subThreadId } })
      .catch(() => null),
  ]);

  if (!row && !snapshot) {
    return NextResponse.json({ error: "未找到该子代理执行记录" }, { status: 404 });
  }

  const values = (snapshot?.values ?? {}) as Record<string, unknown>;
  const rawMessages = Array.isArray(values.messages)
    ? (values.messages as BaseMessage[])
    : [];
  const hydratedMessages = hydrateCheckpointMessages(rawMessages, subThreadId);

  const meta: SubagentCardData = row
    ? subagentRowToCardData(row)
    : {
        subagentId: normalizedSubId,
        batchId: normalizedSubId,
        role:
          values.role === "reviewer" ||
          values.role === "verifier" ||
          values.role === "coder"
            ? values.role
            : "explore",
        title: typeof values.title === "string" ? values.title : "子代理任务",
        prompt: typeof values.prompt === "string" ? values.prompt : "",
        scopePaths: Array.isArray(values.scopePaths)
          ? (values.scopePaths as string[])
          : [],
        model: "deepseek-flash",
        status: "completed",
        stepCount: typeof values.stepCount === "number" ? values.stepCount : 0,
        toolCallCount:
          typeof values.toolCallCount === "number" ? values.toolCallCount : 0,
        durationMs: 0,
        mutated: values.mutated === true,
        summary:
          typeof values.finalReport === "string"
            ? values.finalReport.slice(0, 360)
            : undefined,
      };

  return NextResponse.json({
    meta,
    messages: hydratedMessages,
  } satisfies SubagentDetailResponse);
}
