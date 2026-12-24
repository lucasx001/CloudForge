"use server";

import { updateTag } from "next/cache";
import { z } from "zod";
import { MAX_ATTACHMENTS_PER_TURN } from "@/lib/attachments/types";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { parseGitHubRepoUrl } from "@/lib/code-agent/github";
import { syncSessionPrState } from "@/lib/code-agent/pr-lifecycle";
import {
  clearAgentTaskActiveRun,
  getAgentTaskByActiveRunId,
  getAgentTaskById,
  getReadyAttachmentsByIdsForThread,
  setAgentTaskActiveRun,
  updateAgentTaskPromptIfDefault,
  updateAgentTaskStatus,
  upsertAgentTask,
} from "@cloudforge/db";
import { mintRepoScopedTokenForUser } from "@/lib/github-app/client";
import { resolveLlmModel, resolveLlmTarget } from "@cloudforge/llm/registry";
import { getE2BApiKey } from "@cloudforge/sandbox/e2b-provider";
import { getSandboxProvider } from "@cloudforge/sandbox/registry";
import { toSafeErrorMessage } from "@/lib/server/error-response";
import { checkAgentTaskOwnership } from "@/lib/server/task-ownership";
import { conversationCacheTag } from "@/lib/server/session-cache";
import {
  assertTriggerConfigured,
  cancelTriggerRunSafe,
  countHydratedMessagesForThread,
  inspectTriggerRun,
  triggerAgentTurnRun,
} from "@/lib/trigger/server";
import type {
  AgentResumePayload,
  ClarificationAnswerItem,
  SlashCommand,
} from "@/lib/unified-agent/graph";

const dispatchTurnInputSchema = z
  .object({
    message: z.string().optional().default(""),
    slashCommand: z.enum(["plan", "subagent", "compact"]).nullable().optional(),
    repoUrl: z.string().optional(),
    baseBranch: z.string().optional(),
    model: z.string().optional(),
    threadId: z.string().optional(),
    attachmentIds: z
      .array(z.string().trim().min(1))
      .max(MAX_ATTACHMENTS_PER_TURN, `单次最多上传 ${MAX_ATTACHMENTS_PER_TURN} 个附件`)
      .optional(),
  })
  .refine(
    (val) =>
      val.slashCommand === "compact" ||
      val.message.trim().length > 0 ||
      (val.attachmentIds?.length ?? 0) > 0,
    {
      message: "请输入消息或至少上传一个附件",
    }
  );

export interface DispatchAgentTurnInput {
  message: string;
  slashCommand?: SlashCommand | null;
  repoUrl?: string;
  baseBranch?: string;
  model?: string;
  threadId?: string;
  attachmentIds?: string[];
}

const clarificationAnswerSchema = z.object({
  questionId: z.string().trim().min(1),
  selectedKeys: z.array(z.string()),
  customText: z.string().optional(),
});

const dispatchResumeInputSchema = z.object({
  threadId: z.string().trim().min(1, "缺少合法的 threadId"),
  action: z.enum([
    "approve_pr",
    "revise",
    "finish",
    "approve_plan",
    "revise_plan",
    "cancel_plan",
    "answer_clarification",
  ]),
  prTitle: z.string().optional(),
  prBody: z.string().optional(),
  feedback: z.string().optional(),
  answers: z.array(clarificationAnswerSchema).optional(),
  note: z.string().optional(),
  model: z.string().optional(),
  displayText: z.string().optional(),
});

export interface DispatchAgentResumeInput {
  threadId: string;
  action: AgentResumePayload["action"];
  prTitle?: string;
  prBody?: string;
  feedback?: string;
  answers?: ClarificationAnswerItem[];
  note?: string;
  model?: string;
  displayText?: string;
}

export type DispatchAgentActionResult =
  | {
      ok: true;
      threadId: string;
      runId: string;
      publicAccessToken: string;
      apiUrl: string;
    }
  | {
      ok: false;
      code: "PR_MERGED" | "PR_CLOSED";
      threadId: string;
      prState: "merged" | "closed";
      prUrl: string | null;
      prNumber: number | null;
      error: string;
    }
  | {
      ok: false;
      code: "CONFLICT";
      activeRunId: string;
      error: string;
    }
  | {
      ok: false;
      code: "ERROR";
      error: string;
    };

const LLM_RESUMING_ACTIONS = new Set<AgentResumePayload["action"]>([
  "revise",
  "approve_plan",
  "revise_plan",
  "answer_clarification",
]);

/**
 * 各「等待人工介入」状态下允许的 resume action 白名单。
 * `graph.ts` 的 `planReviewNode` / `publishApprovalNode` 对未知 action 有兜底分支
 * （分别落到 `cancel_plan` / `finish`），若在等待态误发其它 action，
 * 会静默取消规划或静默丢弃待推送的 diff，因此必须在派发前拦截。
 * 未列出的状态（状态不同步等）保守放行，避免把用户卡死。
 */
const ALLOWED_RESUME_ACTIONS: Record<string, readonly string[]> = {
  awaiting_clarification: ["answer_clarification"],
  awaiting_plan_review: ["approve_plan", "revise_plan", "cancel_plan"],
  awaiting_approval: ["approve_pr", "revise", "finish"],
};

/**
 * 派发新一轮 CloudForge Agent 执行任务到 Trigger.dev，返回端到端强类型凭证。
 */
export async function dispatchAgentTurnAction(
  input: DispatchAgentTurnInput
): Promise<DispatchAgentActionResult> {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return {
      ok: false,
      code: "ERROR",
      error: "请先通过 GitHub 登录并授权允许访问的仓库",
    };
  }

  const parsed = dispatchTurnInputSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      code: "ERROR",
      error: parsed.error.issues[0]?.message || "请输入消息或编码任务",
    };
  }

  const body = parsed.data;
  const rawMessage = body.message.trim();
  const requestedAttachmentIds = Array.from(
    new Set((body.attachmentIds ?? []).map((id) => id.trim()).filter(Boolean))
  );
  const slashCommand: "none" | "plan" | "subagent" | "compact" =
    body.slashCommand === "plan"
      ? "plan"
      : body.slashCommand === "subagent"
        ? "subagent"
        : body.slashCommand === "compact"
          ? "compact"
          : "none";
  const turnInput =
    slashCommand === "compact"
      ? rawMessage
      : rawMessage ||
        (slashCommand === "plan"
          ? "请结合我上传的附件内容，分析当前仓库现状并输出详细的 implement.md 实施方案。"
          : slashCommand === "subagent"
            ? "请结合我上传的附件内容，拆解并委派子代理完成调研与处理。"
            : "请解析并分析我上传的附件内容。");

  let resolvedModel: string;
  try {
    assertTriggerConfigured();
    const target = resolveLlmTarget(body.model);
    target.provider.assertConfigured();
    resolvedModel = target.modelId;
    if (getSandboxProvider().name === "e2b") {
      getE2BApiKey();
    }
  } catch (err) {
    return {
      ok: false,
      code: "ERROR",
      error: err instanceof Error ? err.message : "服务端缺少必需配置",
    };
  }

  const threadId = body.threadId?.trim() || crypto.randomUUID();
  const existingTask = await getAgentTaskById(threadId);
  if (existingTask) {
    // fail-closed 归属校验：`agent_tasks.user_id` 可空（用户被删除后外键 set null），
    // 因此 NULL 绝不能被当作「放行」。
    const access = checkAgentTaskOwnership(existingTask, auth.user.id, {
      forbidden: "无权访问该会话",
    });
    if (!access.ok) {
      return { ok: false, code: "ERROR", error: access.error };
    }
  }

  if (requestedAttachmentIds.length > 0) {
    const readyAttachments = await getReadyAttachmentsByIdsForThread({
      threadId,
      userId: auth.user.id,
      attachmentIds: requestedAttachmentIds,
    });
    if (readyAttachments.length !== requestedAttachmentIds.length) {
      return {
        ok: false,
        code: "ERROR",
        error: "部分附件尚未解析完成、不存在或不属于当前会话，请检查附件后重试",
      };
    }
  }

  if (existingTask?.active_run_id) {
    // 只有确认 Run 已终结（terminal）才允许清账并派发新 Run：
    // `lifecycle === "unknown"`（Trigger.dev 未配置 / 429 / 5xx）说明无法判定，
    // 必须按「仍可能运行」保守处理，否则会清账并重复派发同一 turn
    // （第二个 Run 被 concurrencyKey 排队后串行再跑一遍 → 重复改文件、重复开 PR）。
    const inspected = await inspectTriggerRun(existingTask.active_run_id);
    if (inspected.lifecycle !== "terminal") {
      return {
        ok: false,
        code: "CONFLICT",
        activeRunId: existingTask.active_run_id,
        error:
          inspected.lifecycle === "active"
            ? "当前会话已有后台任务正在运行，请等待完成或先点击「停止生成」"
            : "当前会话的前一个后台任务状态未知（Trigger.dev 暂时不可用），请稍后重试或先点击「停止生成」",
      };
    }
    await clearAgentTaskActiveRun({
      id: threadId,
      expectedRunId: existingTask.active_run_id,
    }).catch(() => {});
  }

  const rawRepoInput = existingTask
    ? `https://github.com/${existingTask.repo_full_name}`
    : (body.repoUrl?.trim() ?? "");

  if (!rawRepoInput) {
    return {
      ok: false,
      code: "ERROR",
      error: "请先在左侧点击「新建会话」并选择一个已授权的 GitHub 仓库",
    };
  }

  let parsedRepo: ReturnType<typeof parseGitHubRepoUrl>;
  try {
    parsedRepo = parseGitHubRepoUrl(rawRepoInput);
  } catch (err) {
    return {
      ok: false,
      code: "ERROR",
      error: err instanceof Error ? err.message : "GitHub 仓库地址无效",
    };
  }

  const minted = await mintRepoScopedTokenForUser({
    userId: auth.user.id,
    userAccessToken: auth.userAccessToken,
    owner: parsedRepo.owner,
    repo: parsedRepo.repo,
  });

  if (!minted) {
    return {
      ok: false,
      code: "ERROR",
      error: `仓库 ${parsedRepo.fullName} 未获得 GitHub App 授权，请前往 GitHub 选择授权该仓库后再试`,
    };
  }

  if (existingTask?.pr_number) {
    const prSync = await syncSessionPrState({
      task: existingTask,
      githubToken: minted.token,
    });
    if (prSync.prState === "merged") {
      updateTag(conversationCacheTag(threadId));
      return {
        ok: false,
        code: "PR_MERGED",
        threadId,
        prState: "merged",
        prUrl: prSync.prUrl,
        prNumber: prSync.prNumber,
        error: `PR #${prSync.prNumber} 已合并，当前会话已完成并销毁沙箱，禁止继续修改。`,
      };
    }
    if (prSync.prState === "closed") {
      updateTag(conversationCacheTag(threadId));
      return {
        ok: false,
        code: "PR_CLOSED",
        threadId,
        prState: "closed",
        prUrl: prSync.prUrl,
        prNumber: prSync.prNumber,
        error: `PR #${prSync.prNumber} 已关闭且沙箱已销毁，请先 Reopen 该 PR 并重新分配沙箱后再继续。`,
      };
    }
  }

  const effectiveBaseBranch =
    existingTask?.base_branch?.trim() || body.baseBranch?.trim() || undefined;
  const model = resolvedModel;
  const displayPrompt =
    slashCommand === "plan"
      ? `/plan ${turnInput}`
      : slashCommand === "subagent"
        ? `/subagent ${turnInput}`
        : slashCommand === "compact"
          ? turnInput
            ? `/compact ${turnInput}`
            : "/compact"
          : turnInput;

  const baseMsgCount = await countHydratedMessagesForThread(threadId);
  updateTag(conversationCacheTag(threadId));

  if (existingTask) {
    await updateAgentTaskPromptIfDefault(threadId, displayPrompt);
    await updateAgentTaskStatus({
      id: threadId,
      status: "running",
    });
  } else {
    await upsertAgentTask({
      id: threadId,
      userId: auth.user.id,
      repoFullName: parsedRepo.fullName,
      baseBranch: effectiveBaseBranch ?? null,
      taskPrompt: displayPrompt.slice(0, 120),
      status: "running",
    });
  }

  let dispatchedRunId: string | null = null;
  try {
    const dispatched = await triggerAgentTurnRun({
      kind: "stream",
      threadId,
      userId: auth.user.id,
      model,
      turnInput,
      slashCommand,
      repoUrl: parsedRepo.htmlUrl,
      ...(effectiveBaseBranch ? { baseBranch: effectiveBaseBranch } : {}),
      ...(requestedAttachmentIds.length > 0
        ? { attachmentIds: requestedAttachmentIds }
        : {}),
    });
    dispatchedRunId = dispatched.runId;

    // CAS 抢占：仅当会话当前无活跃 Run 时写入成功，
    // 失败说明另一个标签页 / 并发请求已经占用了该会话，需撤销本次派发。
    const { acquired } = await setAgentTaskActiveRun({
      id: threadId,
      runId: dispatched.runId,
      baseMsgCount,
      userPrompt: displayPrompt,
      status: "running",
    });
    if (!acquired) {
      await cancelTriggerRunSafe(dispatched.runId).catch(() => {});
      return {
        ok: false,
        code: "CONFLICT",
        activeRunId: dispatched.runId,
        error: "该会话已被另一个并发任务占用，本次派发已取消，请刷新后重试",
      };
    }

    return {
      ok: true,
      threadId,
      runId: dispatched.runId,
      publicAccessToken: dispatched.publicAccessToken,
      apiUrl: dispatched.apiUrl,
    };
  } catch (err) {
    // 失败兜底清账必须带 expectedRunId（CAS），
    // 否则会无条件抹掉另一个标签页刚写入的 active_run_id。
    if (dispatchedRunId) {
      await clearAgentTaskActiveRun({
        id: threadId,
        expectedRunId: dispatchedRunId,
        status: "failed",
      }).catch(() => {});
    } else {
      await updateAgentTaskStatus({
        id: threadId,
        status: "failed",
      }).catch(() => {});
    }

    return {
      ok: false,
      code: "ERROR",
      error: `派发 Trigger.dev 任务失败：${toSafeErrorMessage(
        err,
        "未知错误",
        [minted.token]
      )}`,
    };
  }
}

/**
 * 派发 HITL 恢复任务（澄清回答 / Plan 审批 / Diff & PR 审批）到 Trigger.dev。
 */
export async function dispatchAgentResumeAction(
  input: DispatchAgentResumeInput
): Promise<DispatchAgentActionResult> {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return { ok: false, code: "ERROR", error: "请先使用 GitHub 登录" };
  }

  const parsed = dispatchResumeInputSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      code: "ERROR",
      error: "缺少合法的 threadId 或 resume action",
    };
  }

  const body = parsed.data;
  const { threadId, action } = body;

  const task = await getAgentTaskById(threadId);
  if (task) {
    // fail-closed 归属校验（同 dispatchAgentTurnAction）：`user_id` 为 NULL 视为无权。
    const access = checkAgentTaskOwnership(task, auth.user.id, {
      forbidden: "无权操作该会话",
    });
    if (!access.ok) {
      return { ok: false, code: "ERROR", error: access.error };
    }
  }

  if (task?.pr_number) {
    const prSync = await syncSessionPrState({
      task,
      userId: auth.user.id,
      userAccessToken: auth.userAccessToken,
    });
    if (prSync.prState === "merged") {
      updateTag(conversationCacheTag(threadId));
      return {
        ok: false,
        code: "PR_MERGED",
        threadId,
        prState: "merged",
        prUrl: prSync.prUrl,
        prNumber: prSync.prNumber,
        error: `PR #${prSync.prNumber} 已合并，当前会话已完成并销毁沙箱，禁止继续修改。`,
      };
    }
    if (prSync.prState === "closed") {
      updateTag(conversationCacheTag(threadId));
      return {
        ok: false,
        code: "PR_CLOSED",
        threadId,
        prState: "closed",
        prUrl: prSync.prUrl,
        prNumber: prSync.prNumber,
        error: `PR #${prSync.prNumber} 已关闭且沙箱已销毁，请先 Reopen 该 PR 并重新分配沙箱后再继续。`,
      };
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
    return {
      ok: false,
      code: "ERROR",
      error: err instanceof Error ? err.message : "服务端缺少必需配置",
    };
  }

  if (task?.active_run_id) {
    // 同 stream 派发：只有确认 Run 已终结才清账，`unknown` 一律按「仍可能运行」保守处理。
    const inspected = await inspectTriggerRun(task.active_run_id);
    if (inspected.lifecycle !== "terminal") {
      return {
        ok: false,
        code: "CONFLICT",
        activeRunId: task.active_run_id,
        error:
          inspected.lifecycle === "active"
            ? "当前会话已有后台任务正在运行，请等待完成或先点击「停止生成」"
            : "当前会话的前一个后台任务状态未知（Trigger.dev 暂时不可用），请稍后重试或先点击「停止生成」",
      };
    }
    await clearAgentTaskActiveRun({
      id: threadId,
      expectedRunId: task.active_run_id,
    }).catch(() => {});
  }

  let resumePayload: AgentResumePayload;
  if (action === "answer_clarification") {
    const answers: ClarificationAnswerItem[] = (body.answers ?? []).map(
      (item) => ({
        questionId: item.questionId.trim(),
        selectedKeys: item.selectedKeys
          .filter((k) => Boolean(k.trim()))
          .map((k) => k.trim().toUpperCase()),
        customText: item.customText?.trim() || undefined,
      })
    );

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

  const model = resolvedModel;
  const previousStatus = task?.status;

  // 白名单校验：阻止在等待态误发其它 action 导致 graph 兜底分支静默取消规划 / 丢弃 diff。
  const allowedActions = previousStatus
    ? ALLOWED_RESUME_ACTIONS[previousStatus]
    : undefined;
  if (allowedActions && !allowedActions.includes(action)) {
    return {
      ok: false,
      code: "ERROR",
      error: `当前会话处于「${previousStatus}」状态，不支持该操作；可选操作：${allowedActions.join("、")}`,
    };
  }

  const baseMsgCount = await countHydratedMessagesForThread(threadId);

  updateTag(conversationCacheTag(threadId));
  await updateAgentTaskStatus({
    id: threadId,
    status: "running",
  }).catch(() => {});

  let dispatchedRunId: string | null = null;
  try {
    const dispatched = await triggerAgentTurnRun({
      kind: "resume",
      threadId,
      userId: auth.user.id,
      model,
      resumePayload,
    });
    dispatchedRunId = dispatched.runId;

    // CAS 抢占：并发恢复请求互相覆盖 active_run_id 会导致同一 turn 被重复执行。
    const { acquired } = await setAgentTaskActiveRun({
      id: threadId,
      runId: dispatched.runId,
      baseMsgCount,
      userPrompt: body.displayText?.trim() || null,
      status: "running",
    });
    if (!acquired) {
      await cancelTriggerRunSafe(dispatched.runId).catch(() => {});
      return {
        ok: false,
        code: "CONFLICT",
        activeRunId: dispatched.runId,
        error: "该会话已被另一个并发任务占用，本次派发已取消，请刷新后重试",
      };
    }

    return {
      ok: true,
      threadId,
      runId: dispatched.runId,
      publicAccessToken: dispatched.publicAccessToken,
      apiUrl: dispatched.apiUrl,
    };
  } catch (err) {
    const fallbackStatus =
      previousStatus &&
      (previousStatus === "awaiting_clarification" ||
        previousStatus === "awaiting_plan_review" ||
        previousStatus === "awaiting_approval")
        ? previousStatus
        : "failed";
    if (dispatchedRunId) {
      await clearAgentTaskActiveRun({
        id: threadId,
        expectedRunId: dispatchedRunId,
        status: fallbackStatus,
      }).catch(() => {});
    } else {
      await updateAgentTaskStatus({
        id: threadId,
        status: fallbackStatus,
      }).catch(() => {});
    }

    return {
      ok: false,
      code: "ERROR",
      error: `派发 Trigger.dev 恢复任务失败：${toSafeErrorMessage(
        err,
        "未知错误"
      )}`,
    };
  }
}

const cancelRunInputSchema = z.object({
  runId: z.string().trim().min(1, "缺少 runId"),
  threadId: z.string().trim().optional(),
});

export type CancelAgentRunActionResult =
  | {
      ok: true;
      runId: string;
      threadId?: string;
      alreadyFinished?: boolean;
    }
  | {
      ok: false;
      error: string;
    };

export async function cancelAgentRunAction(input: {
  runId: string;
  threadId?: string;
}): Promise<CancelAgentRunActionResult> {
  const parsed = cancelRunInputSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "缺少 runId" };
  }

  const auth = await getAuthenticatedUser();
  if (!auth) {
    return { ok: false, error: "请先使用 GitHub 登录" };
  }

  const { runId, threadId: bodyThreadId } = parsed.data;

  // 取消必须按会话作用域处理：前端 `store.activeRunId` 是全局单值，
  // 切换会话瞬间点击「停止生成」可能携带上一个会话的 runId，
  // 若按 runId 反查会话就可能取消掉别人的 Run。
  const task = bodyThreadId
    ? await getAgentTaskById(bodyThreadId)
    : await getAgentTaskByActiveRunId(runId);

  if (!task) {
    return { ok: false, error: "未找到关联的会话任务" };
  }

  // fail-closed 归属校验：`user_id` 为 NULL 视为无权（禁止 `task.user_id && ...` 的松散判断）。
  const access = checkAgentTaskOwnership(task, auth.user.id, {
    forbidden: "无权取消该任务",
  });
  if (!access.ok) {
    return { ok: false, error: access.error };
  }

  if (task.active_run_id !== runId) {
    // 本次取消请求的 runId 与该会话当前 Run 不一致（含会话已无活跃 Run）：
    // 视为「已结束」，绝不能去取消其它 Run。
    return { ok: true, runId, threadId: task.id, alreadyFinished: true };
  }

  await cancelTriggerRunSafe(runId);
  updateTag(conversationCacheTag(task.id));
  await clearAgentTaskActiveRun({
    id: task.id,
    expectedRunId: runId,
    status: "stopped",
  }).catch(() => {});

  return {
    ok: true,
    runId,
    threadId: task.id,
  };
}
