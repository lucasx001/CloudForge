import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { parseGitHubRepoUrl, resolveGitHubToken } from "@/lib/code-agent/github";
import { createUnifiedAgentSseResponse } from "@/lib/code-agent/sse";
import {
  getAgentTaskById,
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
  type RequestedMode,
  inferAutoMode,
} from "@/lib/unified-agent/graph";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

interface UnifiedAgentRequestBody {
  message?: string;
  task?: string;
  mode?: RequestedMode;
  repoUrl?: string;
  baseBranch?: string;
  model?: string;
  githubToken?: string;
  threadId?: string;
}

export async function POST(req: Request) {
  let body: UnifiedAgentRequestBody;
  try {
    body = (await req.json()) as UnifiedAgentRequestBody;
  } catch {
    return NextResponse.json(
      { error: "请求体必须是合法的 JSON" },
      { status: 400 }
    );
  }

  const turnInput = (body.message ?? body.task ?? "").trim();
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

  const requestedMode: RequestedMode =
    body.mode === "chat" ||
    body.mode === "plan" ||
    body.mode === "code" ||
    body.mode === "auto"
      ? body.mode
      : "auto";

  const rawRepoUrl = body.repoUrl?.trim() ?? "";
  const predictedMode =
    requestedMode === "auto"
      ? inferAutoMode(turnInput, Boolean(rawRepoUrl))
      : requestedMode;

  let parsedRepo: ReturnType<typeof parseGitHubRepoUrl> | null = null;
  if (predictedMode === "code") {
    try {
      parsedRepo = parseGitHubRepoUrl(rawRepoUrl);
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "GitHub 仓库地址无效" },
        { status: 400 }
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
  } else if (rawRepoUrl) {
    try {
      parsedRepo = parseGitHubRepoUrl(rawRepoUrl);
    } catch {
      parsedRepo = null;
    }
  }

  const threadId = body.threadId?.trim() || crypto.randomUUID();
  const model = resolveDeepSeekModel(body.model);

  let resolvedToken: string | undefined;
  let authMode: "github_app" | "pat" | "public" = "public";
  const auth = await getAuthenticatedUser(req);

  if (parsedRepo && predictedMode === "code") {
    if (auth) {
      try {
        const minted = await mintRepoScopedTokenForUser({
          userId: auth.user.id,
          userAccessToken: auth.userAccessToken,
          owner: parsedRepo.owner,
          repo: parsedRepo.repo,
        });
        if (minted) {
          resolvedToken = minted.token;
          authMode = "github_app";
        }
      } catch {
        // GitHub App 签发失败时回退 PAT 或公开库只读
      }
    }

    if (!resolvedToken) {
      const fallbackPat = resolveGitHubToken(body.githubToken);
      if (fallbackPat) {
        resolvedToken = fallbackPat;
        authMode = "pat";
      }
    }

    await upsertAgentTask({
      id: threadId,
      userId: auth?.user.id ?? null,
      repoFullName: parsedRepo.fullName,
      baseBranch: body.baseBranch?.trim() || null,
      taskPrompt: turnInput,
      status: "running",
    });
  }

  return createUnifiedAgentSseResponse({
    req,
    threadId,
    model,
    githubToken: resolvedToken,
    authMode,
    trackTaskInDb: predictedMode === "code",
    input: {
      turnInput,
      requestedMode,
      ...(rawRepoUrl ? { repoUrl: rawRepoUrl } : {}),
      ...(body.baseBranch?.trim()
        ? { baseBranch: body.baseBranch.trim() }
        : {}),
    },
  });
}

export async function DELETE(req: Request) {
  const url = new URL(req.url);
  let threadId = url.searchParams.get("threadId")?.trim();

  if (!threadId) {
    try {
      const body = (await req.json()) as { threadId?: string };
      threadId = body.threadId?.trim();
    } catch {
      // 忽略空 body
    }
  }

  if (!threadId) {
    return NextResponse.json({ error: "缺少 threadId" }, { status: 400 });
  }

  const task = await getAgentTaskById(threadId);
  await destroySandboxSession(threadId, task?.sandbox_id);
  await updateAgentTaskStatus({ id: threadId, status: "stopped" });
  return NextResponse.json({ ok: true, threadId });
}
