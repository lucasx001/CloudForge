import { revalidateTag } from "next/cache";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedUser } from "@/lib/auth/session";
import {
  commitAndPushWorkBranch,
  parseGitHubRepoUrl,
} from "@/lib/code-agent/github";
import { syncSessionPrState } from "@/lib/code-agent/pr-lifecycle";
import { getAgentTaskById } from "@/lib/db";
import { mintRepoScopedTokenForUser } from "@/lib/github-app/client";
import { ensureSessionSandboxForRoute } from "@/lib/sandbox/restore";
import { redactSecrets } from "@/lib/sandbox/types";
import { conversationCacheTag } from "@/lib/server/session-cache";
import { inspectTriggerRun } from "@/lib/trigger/server";
import { getUnifiedAgentGraph } from "@/lib/unified-agent/graph";

export const maxDuration = 120;

interface RouteContext {
  params: Promise<{ id: string }>;
}

const gitPushInputSchema = z.object({
  commitMessage: z
    .string()
    .trim()
    .min(1, "请输入 Commit Message")
    .max(200, "Commit Message 不能超过 200 个字符"),
});

export async function POST(req: Request, context: RouteContext) {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json(
      { ok: false, error: "请先通过 GitHub 登录" },
      { status: 401 }
    );
  }

  const { id } = await context.params;
  const threadId = id?.trim();
  if (!threadId) {
    return NextResponse.json(
      { ok: false, error: "缺少会话 ID" },
      { status: 400 }
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json(
      { ok: false, error: "请求体必须是合法的 JSON" },
      { status: 400 }
    );
  }

  const parsed = gitPushInputSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      {
        ok: false,
        error: parsed.error.issues[0]?.message || "请输入合法的 Commit Message",
      },
      { status: 400 }
    );
  }

  const task = await getAgentTaskById(threadId);
  if (!task) {
    return NextResponse.json(
      { ok: false, error: "会话不存在" },
      { status: 404 }
    );
  }

  if (task.user_id && task.user_id !== auth.user.id) {
    return NextResponse.json(
      { ok: false, error: "无权操作该会话" },
      { status: 403 }
    );
  }

  if (task.active_run_id) {
    const inspected = await inspectTriggerRun(task.active_run_id);
    if (inspected?.isActive) {
      return NextResponse.json(
        {
          ok: false,
          error: "Agent 正在执行任务中，请等待当前任务完成后再手动 Commit & Push",
        },
        { status: 409 }
      );
    }
  }

  let parsedRepo: ReturnType<typeof parseGitHubRepoUrl>;
  try {
    parsedRepo = parseGitHubRepoUrl(`https://github.com/${task.repo_full_name}`);
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : "无效的 GitHub 仓库",
      },
      { status: 400 }
    );
  }

  const minted = await mintRepoScopedTokenForUser({
    userId: auth.user.id,
    userAccessToken: auth.userAccessToken,
    owner: parsedRepo.owner,
    repo: parsedRepo.repo,
  });

  if (!minted) {
    return NextResponse.json(
      {
        ok: false,
        error: `仓库 ${parsedRepo.fullName} 未获得 GitHub App 写权限授权，请先在 GitHub 授权后再推送`,
      },
      { status: 403 }
    );
  }

  if (task.pr_number) {
    const prSync = await syncSessionPrState({
      task,
      githubToken: minted.token,
    });
    if (prSync.prState === "merged") {
      revalidateTag(conversationCacheTag(threadId), { expire: 0 });
      return NextResponse.json(
        {
          ok: false,
          error: `PR #${prSync.prNumber} 已合并，会话已锁定，禁止继续推送`,
        },
        { status: 409 }
      );
    }
    if (prSync.prState === "closed") {
      revalidateTag(conversationCacheTag(threadId), { expire: 0 });
      return NextResponse.json(
        {
          ok: false,
          error: `PR #${prSync.prNumber} 已关闭，请先 Reopen PR 并恢复沙箱后再推送`,
        },
        { status: 409 }
      );
    }
  }

  let ensured: Awaited<ReturnType<typeof ensureSessionSandboxForRoute>>;
  try {
    ensured = await ensureSessionSandboxForRoute({
      threadId,
      task,
      auth,
      githubToken: minted.token,
    });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error:
          err instanceof Error
            ? err.message
            : "连接或重建云端沙箱失败，请稍后重试",
      },
      { status: 500 }
    );
  }

  if (ensured.recreated && ensured.hadSavedDiff && !ensured.diffRestored) {
    return NextResponse.json(
      {
        ok: false,
        error:
          "原云端沙箱已超时释放，重建后未能自动完整回放未提交改动（patch 冲突），为避免推送不完整代码已中止。请在对话中让 Agent 重新核对并修改后再推送。",
      },
      { status: 409 }
    );
  }

  const { session, sandboxMeta, recreated } = ensured;
  const baseBranch = sandboxMeta.baseBranch;
  const workBranch = sandboxMeta.workBranch;

  const secrets = [minted.token, encodeURIComponent(minted.token)];

  try {
    const result = await commitAndPushWorkBranch({
      session,
      repo: parsedRepo,
      workBranch,
      commitMessage: parsed.data.commitMessage,
      existingPrNumber: task.pr_number ?? undefined,
      token: minted.token,
    });

    const [changedFiles, diff] = await Promise.all([
      session.getChangedFiles(),
      session.getGitDiff(),
    ]);

    // 同步清空检查点中的未提交 Diff（若工作区已干净）
    try {
      const unifiedGraph = await getUnifiedAgentGraph();
      await unifiedGraph.updateState(
        { configurable: { thread_id: threadId } },
        {
          changedFiles,
          diff,
        }
      );
    } catch {
      // 检查点未初始化时忽略
    }

    revalidateTag(conversationCacheTag(threadId), { expire: 0 });

    const compareUrl = `${parsedRepo.htmlUrl}/compare/${encodeURIComponent(baseBranch)}...${encodeURIComponent(workBranch)}`;

    return NextResponse.json({
      ok: true,
      commitSha: result.commitSha,
      committed: result.committed,
      pushed: result.pushed,
      workBranch,
      baseBranch,
      repoFullName: parsedRepo.fullName,
      compareUrl,
      prUrl: task.pr_url ?? null,
      prNumber: task.pr_number ?? null,
      changedFiles,
      diff,
      sandboxMeta,
      recreated,
    });
  } catch (err) {
    const safeMsg = redactSecrets(
      err instanceof Error ? err.message : "手动 Commit & Push 失败",
      secrets
    );
    return NextResponse.json({ ok: false, error: safeMsg }, { status: 400 });
  }
}
