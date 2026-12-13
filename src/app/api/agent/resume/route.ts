import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { syncSessionPrState } from "@/lib/code-agent/pr-lifecycle";
import {
  clearAgentTaskActiveRun,
  getAgentTaskById,
  setAgentTaskActiveRun,
  updateAgentTaskStatus,
} from "@/lib/db";
import { resolveLlmModel, resolveLlmTarget } from "@/lib/llm/registry";
import {
  assertTriggerConfigured,
  countHydratedMessagesForThread,
  inspectTriggerRun,
  triggerAgentTurnRun,
} from "@/lib/trigger/server";
import type {
  AgentResumePayload,
  ClarificationAnswerItem,
} from "@/lib/unified-agent/graph";


interface AgentResumeBody {
  threadId?: string;
  action?: AgentResumePayload["action"];
  prTitle?: string;
  prBody?: string;
  feedback?: string;
  answers?: ClarificationAnswerItem[];
  note?: string;
  model?: string;
  displayText?: string;
}

const VALID_ACTIONS = new Set<AgentResumePayload["action"]>([
  "approve_pr",
  "revise",
  "finish",
  "approve_plan",
  "revise_plan",
  "cancel_plan",
  "answer_clarification",
]);

const LLM_RESUMING_ACTIONS = new Set<AgentResumePayload["action"]>([
  "revise",
  "approve_plan",
  "revise_plan",
  "answer_clarification",
]);

export async function POST(req: Request) {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json(
      { error: "请先使用 GitHub 登录" },
      { status: 401 }
    );
  }

  let body: AgentResumeBody;
  try {
    body = (await req.json()) as AgentResumeBody;
  } catch {
    return NextResponse.json(
      { error: "请求体必须是合法的 JSON" },
      { status: 400 }
    );
  }

  const threadId = body.threadId?.trim();
  const action = body.action;

  if (!threadId || !action || !VALID_ACTIONS.has(action)) {
    return NextResponse.json(
      { error: "缺少合法的 threadId 或 resume action" },
      { status: 400 }
    );
  }

  const task = await getAgentTaskById(threadId);
  if (task && task.user_id && task.user_id !== auth.user.id) {
    return NextResponse.json({ error: "无权操作该会话" }, { status: 403 });
  }

  if (task?.pr_number) {
    const prSync = await syncSessionPrState({
      task,
      userId: auth.user.id,
      userAccessToken: auth.userAccessToken,
    });
    if (prSync.prState === "merged") {
      return NextResponse.json(
        {
          code: "PR_MERGED",
          prState: "merged",
          prUrl: prSync.prUrl,
          prNumber: prSync.prNumber,
          error: `PR #${prSync.prNumber} 已合并，当前会话已完成并销毁沙箱，禁止继续修改。`,
        },
        { status: 409 }
      );
    }
    if (prSync.prState === "closed") {
      return NextResponse.json(
        {
          code: "PR_CLOSED",
          prState: "closed",
          prUrl: prSync.prUrl,
          prNumber: prSync.prNumber,
          error: `PR #${prSync.prNumber} 已关闭且沙箱已销毁，请先 Reopen 该 PR 并重新分配沙箱后再继续。`,
        },
        { status: 409 }
      );
    }
  }

  let resolvedModel = resolveLlmModel(body.model);
  try {
    assertTriggerConfigured();
    if (LLM_RESUMING_ACTIONS.has(action)) {
      const target = resolveLlmTarget(body.model);
      target.provider.assertConfigured();
      resolvedModel = target.modelId;
    }
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "服务端缺少必需配置" },
      { status: 500 }
    );
  }

  if (task?.active_run_id) {
    const inspected = await inspectTriggerRun(task.active_run_id);
    if (inspected?.isActive) {
      return NextResponse.json(
        {
          error: "当前会话已有后台任务正在运行，请等待完成或先点击「停止生成」",
          activeRunId: task.active_run_id,
        },
        { status: 409 }
      );
    }
    await clearAgentTaskActiveRun({
      id: threadId,
      expectedRunId: task.active_run_id,
    }).catch(() => {});
  }

  let resumePayload: AgentResumePayload;
  if (action === "answer_clarification") {
    const rawAnswers = Array.isArray(body.answers) ? body.answers : [];
    const answers: ClarificationAnswerItem[] = rawAnswers
      .filter(
        (item): item is ClarificationAnswerItem =>
          Boolean(item) && typeof item.questionId === "string"
      )
      .map((item) => ({
        questionId: item.questionId.trim(),
        selectedKeys: Array.isArray(item.selectedKeys)
          ? item.selectedKeys
              .filter(
                (k): k is string => typeof k === "string" && Boolean(k.trim())
              )
              .map((k) => k.trim().toUpperCase())
          : [],
        customText:
          typeof item.customText === "string" && item.customText.trim()
            ? item.customText.trim()
            : undefined,
      }));

    resumePayload = {
      action: "answer_clarification",
      answers,
      note: body.note?.trim() || undefined,
    };
  } else if (
    action === "approve_plan" ||
    action === "revise_plan" ||
    action === "cancel_plan"
  ) {
    resumePayload = {
      action,
      feedback: body.feedback?.trim() || undefined,
    };
  } else {
    resumePayload = {
      action,
      prTitle: body.prTitle?.trim() || undefined,
      prBody: body.prBody?.trim() || undefined,
      feedback: body.feedback?.trim() || undefined,
    };
  }

  const baseMsgCount = await countHydratedMessagesForThread(threadId);
  const model = resolvedModel;

  const previousStatus = task?.status;

  await updateAgentTaskStatus({
    id: threadId,
    status: "running",
  }).catch(() => {});

  try {
    const dispatched = await triggerAgentTurnRun({
      kind: "resume",
      threadId,
      userId: auth.user.id,
      model,
      resumePayload,
    });

    await setAgentTaskActiveRun({
      id: threadId,
      runId: dispatched.runId,
      baseMsgCount,
      userPrompt: body.displayText?.trim() || null,
      status: "running",
    });

    return NextResponse.json({
      threadId,
      runId: dispatched.runId,
      publicAccessToken: dispatched.publicAccessToken,
      apiUrl: dispatched.apiUrl,
    });
  } catch (err) {
    const fallbackStatus =
      previousStatus &&
      (previousStatus === "awaiting_clarification" ||
        previousStatus === "awaiting_plan_review" ||
        previousStatus === "awaiting_approval")
        ? previousStatus
        : "failed";
    await clearAgentTaskActiveRun({
      id: threadId,
      status: fallbackStatus,
    }).catch(() => {});

    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? `派发 Trigger.dev 恢复任务失败：${err.message}`
            : "派发 Trigger.dev 恢复任务失败",
      },
      { status: 502 }
    );
  }
}
