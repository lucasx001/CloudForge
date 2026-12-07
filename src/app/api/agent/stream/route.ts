import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { parseGitHubRepoUrl } from "@/lib/code-agent/github";
import { createUnifiedAgentUiStreamResponse } from "@/lib/code-agent/ui-stream";
import {
  getAgentTaskById,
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
import type { SlashCommand } from "@/lib/unified-agent/graph";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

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
    getDeepSeekApiKey();
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "缺少 DEEPSEEK_API_KEY" },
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

  // 严格限制仅允许已通过 GitHub App 授权的仓库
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

  try {
    if (getSandboxProvider().name === "e2b") {
      getE2BApiKey();
    }
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "缺少 E2B_API_KEY" },
      { status: 500 }
    );
  }

  const effectiveBaseBranch =
    existingTask?.base_branch?.trim() || body.baseBranch?.trim() || undefined;
  const model = resolveDeepSeekModel(body.model);
  const displayPrompt =
    slashCommand === "plan" ? `/plan ${turnInput}` : turnInput;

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

  return createUnifiedAgentUiStreamResponse({
    req,
    threadId,
    model,
    githubToken: minted.token,
    authMode: "github_app",
    input: {
      turnInput,
      slashCommand,
      repoUrl: parsedRepo.htmlUrl,
      ...(effectiveBaseBranch ? { baseBranch: effectiveBaseBranch } : {}),
    },
  });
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

  await destroySandboxSession(threadId, task?.sandbox_id);
  await updateAgentTaskStatus({ id: threadId, status: "stopped" });
  return NextResponse.json({ ok: true, threadId });
}
