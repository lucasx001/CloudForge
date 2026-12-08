import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { parseGitHubRepoUrl } from "@/lib/code-agent/github";
import { syncSessionPrState } from "@/lib/code-agent/pr-lifecycle";
import {
  clearAgentTaskActiveRun,
  getAgentTaskById,
  setAgentTaskActiveRun,
  updateAgentTaskPromptIfDefault,
  updateAgentTaskStatus,
  upsertAgentTask,
} from "@/lib/db";
import { mintRepoScopedTokenForUser } from "@/lib/github-app/client";
import { getDeepSeekApiKey, resolveDeepSeekModel } from "@/lib/llm/deepseek";
import { getE2BApiKey } from "@/lib/sandbox/e2b-provider";
import {
  destroySandboxSession,
  getSandboxProvider,
} from "@/lib/sandbox/registry";
import {
  assertTriggerConfigured,
  cancelTriggerRunSafe,
  countHydratedMessagesForThread,
  inspectTriggerRun,
  triggerAgentTurnRun,
} from "@/lib/trigger/server";
import type { SlashCommand } from "@/lib/unified-agent/graph";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface UnifiedAgentRequestBody {
  message?: string;
  slashCommand?: SlashCommand | null;
  repoUrl?: string;
  baseBranch?: string;
  model?: string;
  threadId?: string;
}

export async function POST(req: Request) {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json(
      { error: "请先通过 GitHub 登录并授权允许访问的仓库" },
      { status: 401 }
    );
  }

  let body: UnifiedAgentRequestBody;
  try {
    body = (await req.json()) as UnifiedAgentRequestBody;
  } catch {
    return NextResponse.json(
      { error: "请求体必须是合法的 JSON" },
      { status: 400 }
    );
  }

  const turnInput = (body.message ?? "").trim();
  if (!turnInput) {
    return NextResponse.json({ error: "请输入消息或编码任务" }, { status: 400 });
  }

  try {
    assertTriggerConfigured();
    getDeepSeekApiKey();
    if (getSandboxProvider().name === "e2b") {
      getE2BApiKey();
    }
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "服务端缺少必需配置" },
      { status: 500 }
    );
  }

  const slashCommand: "none" | "plan" =
    body.slashCommand === "plan" ? "plan" : "none";

  const threadId = body.threadId?.trim() || crypto.randomUUID();
  const existingTask = await getAgentTaskById(threadId);
  if (
    existingTask &&
    existingTask.user_id &&
    existingTask.user_id !== auth.user.id
  ) {
    return NextResponse.json({ error: "无权访问该会话" }, { status: 403 });
  }

  if (existingTask?.active_run_id) {
    const inspected = await inspectTriggerRun(existingTask.active_run_id);
    if (inspected?.isActive) {
      return NextResponse.json(
        {
          error: "当前会话已有后台任务正在运行，请等待完成或先点击「停止生成」",
          activeRunId: existingTask.active_run_id,
        },
        { status: 409 }
      );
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
    return NextResponse.json(
      { error: "请先在左侧点击「新建会话」并选择一个已授权的 GitHub 仓库" },
      { status: 400 }
    );
  }

  let parsedRepo: ReturnType<typeof parseGitHubRepoUrl>;
  try {
    parsedRepo = parseGitHubRepoUrl(rawRepoInput);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "GitHub 仓库地址无效" },
      { status: 400 }
    );
  }

  // 严格校验当前用户有权访问目标 GitHub App 仓库（仅做权限预检，绝不将 Token 放进 Trigger.dev payload）
  const minted = await mintRepoScopedTokenForUser({
    userId: auth.user.id,
    userAccessToken: auth.userAccessToken,
    owner: parsedRepo.owner,
    repo: parsedRepo.repo,
  });

  if (!minted) {
    return NextResponse.json(
      {
        error: `仓库 ${parsedRepo.fullName} 未获得 GitHub App 授权，请前往 GitHub 选择授权该仓库后再试`,
      },
      { status: 403 }
    );
  }

  // 若会话已关联 PR，发送消息前先实时核验 PR 状态：merged 禁止修改，closed 需先 Reopen PR 并重新分配沙箱
  if (existingTask?.pr_number) {
    const prSync = await syncSessionPrState({
      task: existingTask,
      githubToken: minted.token,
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

  const effectiveBaseBranch =
    existingTask?.base_branch?.trim() || body.baseBranch?.trim() || undefined;
  const model = resolveDeepSeekModel(body.model);
  const displayPrompt =
    slashCommand === "plan" ? `/plan ${turnInput}` : turnInput;

  const baseMsgCount = await countHydratedMessagesForThread(threadId);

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
    });

    await setAgentTaskActiveRun({
      id: threadId,
      runId: dispatched.runId,
      baseMsgCount,
      userPrompt: displayPrompt,
      status: "running",
    });

    return NextResponse.json({
      threadId,
      runId: dispatched.runId,
      publicAccessToken: dispatched.publicAccessToken,
      apiUrl: dispatched.apiUrl,
    });
  } catch (err) {
    await clearAgentTaskActiveRun({
      id: threadId,
      status: "failed",
    }).catch(() => {});

    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? `派发 Trigger.dev 任务失败：${err.message}`
            : "派发 Trigger.dev 任务失败",
      },
      { status: 502 }
    );
  }
}

export async function DELETE(req: Request) {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json({ error: "请先使用 GitHub 登录" }, { status: 401 });
  }

  const url = new URL(req.url);
  const threadId = url.searchParams.get("threadId")?.trim();

  if (!threadId) {
    return NextResponse.json({ error: "缺少 threadId" }, { status: 400 });
  }

  const task = await getAgentTaskById(threadId);
  if (task && task.user_id && task.user_id !== auth.user.id) {
    return NextResponse.json({ error: "无权操作该会话" }, { status: 403 });
  }

  if (task?.active_run_id) {
    await cancelTriggerRunSafe(task.active_run_id);
  }
  await destroySandboxSession(threadId, task?.sandbox_id);
  await clearAgentTaskActiveRun({ id: threadId, status: "stopped" });
  return NextResponse.json({ ok: true, threadId });
}
