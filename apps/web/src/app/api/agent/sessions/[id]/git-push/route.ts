import { revalidateTag } from "next/cache";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedUser } from "@/lib/auth/session";
import {
  commitAndPushWorkBranch,
  commitWorkBranchLocally,
  parseGitHubRepoUrl,
  pushBranchAndCreatePr,
} from "@/lib/code-agent/github";
import { syncSessionPrState } from "@/lib/code-agent/pr-lifecycle";
import { getAgentTaskById, updateAgentTaskStatus } from "@cloudforge/db";
import { mintRepoScopedTokenForUser } from "@/lib/github-app/client";
import { ensureSessionSandboxForRoute } from "@/lib/sandbox/restore";
import { redactSecrets } from "@cloudforge/sandbox/types";
import { conversationCacheTag } from "@/lib/server/session-cache";
import {
  summarizeUpstreamError,
  toSafeErrorMessage,
} from "@/lib/server/error-response";
import { checkAgentTaskOwnership } from "@/lib/server/task-ownership";
import { inspectTriggerRun } from "@/lib/trigger/server";
import { getUnifiedAgentGraph } from "@/lib/unified-agent/graph";
import { buildFallbackAngularCommitMessage } from "@/lib/workbench/commit-message-format";

export const maxDuration = 120;

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * Git 操作错误状态码分层：上游 git / GitHub 原始报错一律是裸 Error，
 * 路由层按消息语义收敛状态码，避免把「无权限」误报成 400 让前端无法区分处理。
 */
const GIT_PUSH_FORBIDDEN_HINTS = [
  "未获得 github app 写权限授权",
  "无权",
  "authentication failed",
  "permission denied",
  "could not read username",
  "could not read password",
  "invalid username or password",
  "not authorized",
  "bad credentials",
  "returned error: 401",
  "returned error: 403",
];

const GIT_PUSH_BAD_REQUEST_HINTS = [
  "请输入",
  "无效",
  "不合法",
  "缺少",
  "不能为空",
  "超过",
];

function classifyGitPushErrorStatus(err: unknown): 400 | 403 | 500 {
  const message = (err instanceof Error ? err.message : "").toLowerCase();
  if (GIT_PUSH_FORBIDDEN_HINTS.some((hint) => message.includes(hint))) {
    return 403;
  }
  if (GIT_PUSH_BAD_REQUEST_HINTS.some((hint) => message.includes(hint))) {
    return 400;
  }
  return 500;
}

const gitPushInputSchema = z.object({
  mode: z
    .enum(["commit", "commit_and_push", "create_pr"])
    .optional()
    .default("commit_and_push"),
  commitMessage: z
    .string()
    .trim()
    .max(200, "Commit Message 不能超过 200 个字符")
    .optional()
    .default(""),
  prTitle: z
    .string()
    .trim()
    .max(200, "PR 标题不能超过 200 个字符")
    .optional(),
  prBody: z.string().trim().max(10_000).optional(),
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
  // fail-closed：`agent_tasks.user_id` 可空，NULL 时绝不放行
  const access = checkAgentTaskOwnership(task, auth.user.id, {
    forbidden: "无权操作该会话",
  });
  if (!access.ok) {
    return NextResponse.json(
      { ok: false, error: access.error },
      { status: access.status }
    );
  }
  if (!task) {
    return NextResponse.json(
      { ok: false, error: "会话不存在" },
      { status: 404 }
    );
  }

  if (task.active_run_id) {
    const inspected = await inspectTriggerRun(task.active_run_id).catch(
      () => null
    );
    // 只有确认 Run 已终态（lifecycle === "terminal"）才放行；active 与 unknown
    // 一律保守拒绝，避免与 Agent 并发写同一工作分支。
    if (!inspected || inspected.lifecycle !== "terminal") {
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
  const { mode } = parsed.data;

  const secrets = [minted.token, encodeURIComponent(minted.token)];

  try {
    const preSnap = await session.getDiffSnapshot({ baseBranch, workBranch });
    const hasDirtyFiles =
      preSnap.localChangedFiles.length > 0 || Boolean(preSnap.localDiff.trim());
    const hasBranchChanges =
      preSnap.branchChangedFiles.length > 0 ||
      Boolean(preSnap.branchDiff.trim()) ||
      preSnap.branchCommitCount > 0;

    if (mode === "commit" && !hasDirtyFiles) {
      return NextResponse.json(
        { ok: false, error: "当前工作区没有需要提交的本地改动" },
        { status: 400 }
      );
    }

    if (
      mode === "commit_and_push" &&
      !hasDirtyFiles &&
      preSnap.unpushedCommitCount === 0
    ) {
      return NextResponse.json(
        { ok: false, error: "当前分支所有变更均已推送，无需重复推送" },
        { status: 400 }
      );
    }

    if (mode === "create_pr" && !hasDirtyFiles && !hasBranchChanges) {
      return NextResponse.json(
        { ok: false, error: "当前分支相对主分支暂无任何改动，无法创建 PR" },
        { status: 400 }
      );
    }

    const effectiveCommitMessage =
      parsed.data.commitMessage ||
      parsed.data.prTitle ||
      buildFallbackAngularCommitMessage({
        changedFiles: hasDirtyFiles
          ? preSnap.localChangedFiles
          : preSnap.branchChangedFiles,
        turnInput: task.task_prompt,
        existingPrNumber: task.pr_number ?? undefined,
      });

    let commitSha = "HEAD";
    let committed = false;
    let pushed = false;
    let prUrl: string | null = task.pr_url ?? null;
    let prNumber: number | null = task.pr_number ?? null;
    let prUpdated = false;

    if (mode === "commit") {
      const res = await commitWorkBranchLocally({
        session,
        commitMessage: effectiveCommitMessage,
      });
      commitSha = res.commitSha;
      committed = res.committed;
    } else if (mode === "commit_and_push") {
      const res = await commitAndPushWorkBranch({
        session,
        repo: parsedRepo,
        workBranch,
        commitMessage: effectiveCommitMessage,
        existingPrNumber: task.pr_number ?? undefined,
        token: minted.token,
      });
      commitSha = res.commitSha;
      committed = res.committed;
      pushed = res.pushed;
    } else {
      const resolvedPrTitle =
        parsed.data.prTitle?.trim() || effectiveCommitMessage;
      const defaultBody = [
        "## Summary",
        task.task_prompt && task.task_prompt !== "新会话"
          ? task.task_prompt
          : resolvedPrTitle,
        "",
        "## Changed Files",
        ...(preSnap.branchChangedFiles.length > 0
          ? preSnap.branchChangedFiles
          : preSnap.localChangedFiles
        ).map((f) => `- \`${f.status}\` \`${f.path}\``),
        "",
        "---",
        "_Generated by CloudForge · Cloud Coding Agent_",
      ].join("\n");

      const prResult = await pushBranchAndCreatePr({
        session,
        repo: parsedRepo,
        baseBranch,
        workBranch,
        commitMessage: effectiveCommitMessage,
        prTitle: resolvedPrTitle,
        prBody: parsed.data.prBody?.trim() || defaultBody,
        existingPrNumber: task.pr_number ?? undefined,
        existingPrUrl: task.pr_url ?? undefined,
        token: minted.token,
      });
      prUrl = prResult.prUrl;
      prNumber = prResult.prNumber;
      prUpdated = prResult.updated;
      committed = hasDirtyFiles;
      pushed = true;

      const shaRes = await session.exec("git rev-parse --short HEAD", {
        cwd: session.repoDir,
        timeoutMs: 10_000,
      });
      commitSha = shaRes.stdout.trim() || "HEAD";
    }

    const postSnap = await session.getDiffSnapshot({ baseBranch, workBranch });

    // 更新数据库任务状态与 PR 元信息
    if (mode === "create_pr" && prUrl && prNumber) {
      await updateAgentTaskStatus({
        id: threadId,
        status: "pr_open",
        prUrl,
        prNumber,
        sandboxId: sandboxMeta.sandboxId,
        baseBranch,
        workBranch,
      }).catch(() => {});
    } else if (
      task.status === "awaiting_approval" &&
      postSnap.localChangedFiles.length === 0 &&
      !postSnap.localDiff.trim()
    ) {
      await updateAgentTaskStatus({
        id: threadId,
        status: task.pr_number ? "pr_open" : "ready",
        sandboxId: sandboxMeta.sandboxId,
      }).catch(() => {});
    }

    // 同步检查点中的双视图 Diff 与 PR 元信息
    try {
      const unifiedGraph = await getUnifiedAgentGraph();
      await unifiedGraph.updateState(
        { configurable: { thread_id: threadId } },
        {
          changedFiles: postSnap.localChangedFiles,
          diff: postSnap.localDiff,
          branchChangedFiles: postSnap.branchChangedFiles,
          branchDiff: postSnap.branchDiff,
          unpushedCommitCount: postSnap.unpushedCommitCount,
          branchCommitCount: postSnap.branchCommitCount,
          unpushedDiff: postSnap.unpushedDiff,
          ...(mode === "create_pr" && prUrl && prNumber
            ? { prUrl, prNumber }
            : {}),
        }
      );
    } catch {
      // 检查点未初始化时忽略
    }

    revalidateTag(conversationCacheTag(threadId), { expire: 0 });

    const compareUrl = `${parsedRepo.htmlUrl}/compare/${encodeURIComponent(baseBranch)}...${encodeURIComponent(workBranch)}`;

    return NextResponse.json({
      ok: true,
      mode,
      commitSha,
      committed,
      pushed,
      prUpdated,
      workBranch,
      baseBranch,
      repoFullName: parsedRepo.fullName,
      compareUrl,
      prUrl,
      prNumber,
      changedFiles: postSnap.localChangedFiles,
      diff: postSnap.localDiff,
      branchChangedFiles: postSnap.branchChangedFiles,
      branchDiff: postSnap.branchDiff,
      unpushedCommitCount: postSnap.unpushedCommitCount,
      branchCommitCount: postSnap.branchCommitCount,
      sandboxMeta,
      recreated,
    });
  } catch (err) {
    const status = classifyGitPushErrorStatus(err);
    if (status === 500) {
      // 上游原始异常只回传中文前缀概括，避免泄漏命令回显 / 内部信息
      return NextResponse.json(
        {
          ok: false,
          error: summarizeUpstreamError(
            err,
            "云端 Git 操作失败，请稍后重试",
            secrets
          ),
        },
        { status: 500 }
      );
    }
    return NextResponse.json(
      {
        ok: false,
        error: toSafeErrorMessage(err, "Git 操作执行失败", secrets),
      },
      { status }
    );
  }
}
