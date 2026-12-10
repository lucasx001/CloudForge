import { revalidateTag } from "next/cache";
import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import {
  cloneRepoInSandbox,
  parseGitHubRepoUrl,
  reopenPullRequest,
} from "@/lib/code-agent/github";
import { finalizeCompletedPrSession } from "@/lib/code-agent/pr-lifecycle";
import { getAgentTaskById, updateAgentTaskStatus } from "@/lib/db";
import { mintRepoScopedTokenForUser } from "@/lib/github-app/client";
import { getE2BApiKey } from "@/lib/sandbox/e2b-provider";
import {
  createSandboxSession,
  destroySandboxSession,
  getSandboxProvider,
} from "@/lib/sandbox/registry";
import { redactSecrets } from "@/lib/sandbox/types";
import { conversationCacheTag } from "@/lib/server/session-cache";
import { getUnifiedAgentGraph } from "@/lib/unified-agent/graph";

export const maxDuration = 120;

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function POST(_req: Request, context: RouteContext) {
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
    return NextResponse.json({ error: "无权操作该会话" }, { status: 403 });
  }
  if (!task.pr_number) {
    return NextResponse.json(
      { error: "当前会话尚未关联 Pull Request" },
      { status: 400 }
    );
  }

  try {
    if (getSandboxProvider().name === "e2b") {
      getE2BApiKey();
    }
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "服务端未配置 E2B_API_KEY" },
      { status: 500 }
    );
  }

  const parsedRepo = parseGitHubRepoUrl(task.repo_full_name);
  const minted = await mintRepoScopedTokenForUser({
    userId: auth.user.id,
    userAccessToken: auth.userAccessToken,
    owner: parsedRepo.owner,
    repo: parsedRepo.repo,
  });

  if (!minted) {
    return NextResponse.json(
      {
        error: `仓库 ${parsedRepo.fullName} 未获得 GitHub App 写权限授权，无法 Reopen PR`,
      },
      { status: 403 }
    );
  }

  const secrets = [
    minted.token,
    encodeURIComponent(minted.token),
    process.env.E2B_API_KEY,
    process.env.GITHUB_APP_CLIENT_SECRET,
  ];

  // 1. 先在 GitHub 上重新打开该 PR（若已合并则拒绝并同步状态）
  let reopenedPr: Awaited<ReturnType<typeof reopenPullRequest>>;
  try {
    reopenedPr = await reopenPullRequest({
      repo: parsedRepo,
      prNumber: task.pr_number,
      token: minted.token,
    });
  } catch (err) {
    const message = redactSecrets(
      err instanceof Error ? err.message : "重新打开 PR 失败",
      secrets
    );
    if (message.includes("已合并")) {
      await finalizeCompletedPrSession({
        task,
        prState: "merged",
      });
      return NextResponse.json(
        {
          code: "PR_MERGED",
          prState: "merged",
          prUrl: task.pr_url,
          prNumber: task.pr_number,
          error: message,
        },
        { status: 409 }
      );
    }
    return NextResponse.json({ error: message }, { status: 400 });
  }

  // 2. 分配新的 E2B 云端沙箱，并直接检出该 PR 对应的远端工作分支
  const shortId = threadId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "task";
  const workBranch =
    reopenedPr.headRef || task.work_branch || `codex/${shortId}`;
  const baseBranch = reopenedPr.baseRef || task.base_branch || "main";

  let createdSandboxId: string | null = null;
  try {
    const sandbox = await createSandboxSession(threadId);
    createdSandboxId = sandbox.id;

    const { resolvedBaseBranch } = await cloneRepoInSandbox({
      session: sandbox,
      repo: parsedRepo,
      baseBranch,
      workBranch,
      preferWorkBranch: true,
      token: minted.token,
    });

    await updateAgentTaskStatus({
      id: threadId,
      status: "pr_open",
      sandboxId: sandbox.id,
      baseBranch: resolvedBaseBranch,
      workBranch,
      prUrl: reopenedPr.htmlUrl,
      prNumber: reopenedPr.number,
    });
    revalidateTag(conversationCacheTag(threadId), { expire: 0 });

    // 同步更新 LangGraph 检查点中的沙箱与分支状态，避免下一轮误连旧沙箱或重复应用旧 Diff
    try {
      const unifiedGraph = await getUnifiedAgentGraph();
      await unifiedGraph.updateState(
        { configurable: { thread_id: threadId } },
        {
          sandboxId: sandbox.id,
          sandboxRepoUrl: parsedRepo.cloneUrl,
          repoUrl: parsedRepo.htmlUrl,
          repoFullName: parsedRepo.fullName,
          baseBranch: resolvedBaseBranch,
          workBranch,
          prUrl: reopenedPr.htmlUrl,
          prNumber: reopenedPr.number,
          changedFiles: [],
          diff: "",
        }
      );
    } catch {
      // 检查点未初始化时忽略，后续 turn 会自动初始化
    }

    const updatedAt = Date.now();
    const sandboxMeta = {
      sandboxId: sandbox.id,
      repoFullName: parsedRepo.fullName,
      baseBranch: resolvedBaseBranch,
      workBranch,
    };

    return NextResponse.json({
      ok: true,
      prState: "open" as const,
      session: {
        id: task.id,
        repoFullName: task.repo_full_name,
        baseBranch: resolvedBaseBranch,
        workBranch,
        sandboxId: sandbox.id,
        taskPrompt: task.task_prompt,
        status: "pr_open",
        activeRunId: null,
        prUrl: reopenedPr.htmlUrl,
        prNumber: reopenedPr.number,
        prState: "open" as const,
        createdAt: task.created_at,
        updatedAt,
      },
      sandboxMeta,
    });
  } catch (err) {
    if (createdSandboxId) {
      await destroySandboxSession(threadId, createdSandboxId).catch(() => {});
    }
    const message = redactSecrets(
      err instanceof Error ? err.message : "重新分配 E2B 沙箱失败",
      secrets
    );
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
