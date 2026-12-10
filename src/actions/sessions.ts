"use server";

import { revalidatePath, updateTag } from "next/cache";
import { z } from "zod";
import { getAuthenticatedUser } from "@/lib/auth/session";
import {
  cloneRepoInSandbox,
  parseGitHubRepoUrl,
  reopenPullRequest,
} from "@/lib/code-agent/github";
import { finalizeCompletedPrSession } from "@/lib/code-agent/pr-lifecycle";
import {
  deleteAgentTaskById,
  getAgentTaskById,
  listRecentAgentTasks,
  updateAgentTaskStatus,
} from "@/lib/db";
import { getLangGraphCheckpointer } from "@/lib/db/checkpointer";
import { mintRepoScopedTokenForUser } from "@/lib/github-app/client";
import { getE2BApiKey } from "@/lib/sandbox/e2b-provider";
import {
  createSandboxSession,
  destroySandboxSession,
  getSandboxProvider,
} from "@/lib/sandbox/registry";
import { redactSecrets } from "@/lib/sandbox/types";
import {
  type SessionDetailSnapshot,
  conversationCacheTag,
} from "@/lib/server/session-cache";
import {
  loadSessionDetailSnapshot,
  serializeAgentTaskRow,
} from "@/lib/server/workbench-data";
import { cancelTriggerRunSafe } from "@/lib/trigger/server";
import { getUnifiedAgentGraph } from "@/lib/unified-agent/graph";
import type { SandboxMeta, SessionItem } from "@/stores/types";

const threadIdSchema = z.string().trim().min(1, "缺少会话 ID");

const getSessionDetailInputSchema = z.object({
  threadId: threadIdSchema,
  bypassCache: z.boolean().optional(),
});

export async function listSessionsAction(): Promise<SessionItem[]> {
  const auth = await getAuthenticatedUser();
  if (!auth) return [];

  const tasks = await listRecentAgentTasks(auth.user.id, 30);
  return tasks.map(serializeAgentTaskRow);
}

export type GetSessionDetailActionResult =
  | { ok: true; data: SessionDetailSnapshot }
  | {
      ok: false;
      code: "UNAUTHORIZED" | "BAD_REQUEST" | "NOT_FOUND" | "FORBIDDEN";
      error: string;
    };

export async function getSessionDetailAction(input: {
  threadId: string;
  bypassCache?: boolean;
}): Promise<GetSessionDetailActionResult> {
  const parsed = getSessionDetailInputSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, code: "BAD_REQUEST", error: "缺少会话 ID" };
  }

  const auth = await getAuthenticatedUser();
  if (!auth) {
    return { ok: false, code: "UNAUTHORIZED", error: "请先使用 GitHub 登录" };
  }

  const result = await loadSessionDetailSnapshot(parsed.data.threadId, auth, {
    bypassCache: parsed.data.bypassCache,
  });

  if (result.kind === "not_found") {
    return { ok: false, code: "NOT_FOUND", error: "会话不存在" };
  }
  if (result.kind === "forbidden") {
    return { ok: false, code: "FORBIDDEN", error: "无权访问该会话" };
  }

  return { ok: true, data: result.data };
}

export type DeleteSessionActionResult =
  | { ok: true; id: string }
  | { ok: false; error: string };

export async function deleteSessionAction(
  rawThreadId: string
): Promise<DeleteSessionActionResult> {
  const parsed = threadIdSchema.safeParse(rawThreadId);
  if (!parsed.success) {
    return { ok: false, error: "缺少会话 ID" };
  }

  const auth = await getAuthenticatedUser();
  if (!auth) {
    return { ok: false, error: "请先使用 GitHub 登录" };
  }

  const threadId = parsed.data;
  const task = await getAgentTaskById(threadId);
  if (task && task.user_id && task.user_id !== auth.user.id) {
    return { ok: false, error: "无权删除该会话" };
  }

  if (task?.active_run_id) {
    await cancelTriggerRunSafe(task.active_run_id);
  }

  let sandboxId = task?.sandbox_id ?? null;
  if (!sandboxId) {
    try {
      const unifiedGraph = await getUnifiedAgentGraph();
      const snapshot = await unifiedGraph.getState({
        configurable: { thread_id: threadId },
      });
      const maybeId = (snapshot?.values as Record<string, unknown> | undefined)
        ?.sandboxId;
      if (typeof maybeId === "string" && maybeId.trim()) {
        sandboxId = maybeId.trim();
      }
    } catch {
      // 忽略读取检查点失败
    }
  }

  updateTag(conversationCacheTag(threadId));
  await destroySandboxSession(threadId, sandboxId);
  await deleteAgentTaskById(threadId);

  try {
    const checkpointer = (await getLangGraphCheckpointer()) as {
      deleteThread?: (tid: string) => Promise<void>;
    };
    if (typeof checkpointer.deleteThread === "function") {
      await checkpointer.deleteThread(threadId);
    }
  } catch {
    // 忽略检查点清理异常
  }

  revalidatePath("/");
  revalidatePath(`/conversations/${encodeURIComponent(threadId)}`);

  return { ok: true, id: threadId };
}

export type ReopenClosedPrActionResult =
  | {
      ok: true;
      prState: "open";
      prUrl: string;
      prNumber: number;
      session: SessionItem;
      sandboxMeta: SandboxMeta;
    }
  | {
      ok: false;
      code: "PR_MERGED";
      prState: "merged";
      prUrl: string | null;
      prNumber: number | null;
      error: string;
    }
  | {
      ok: false;
      code: "ERROR";
      error: string;
    };

export async function reopenClosedPrAction(
  rawThreadId: string
): Promise<ReopenClosedPrActionResult> {
  const parsed = threadIdSchema.safeParse(rawThreadId);
  if (!parsed.success) {
    return { ok: false, code: "ERROR", error: "缺少会话 ID" };
  }

  const auth = await getAuthenticatedUser();
  if (!auth) {
    return { ok: false, code: "ERROR", error: "请先使用 GitHub 登录" };
  }

  const threadId = parsed.data;
  const task = await getAgentTaskById(threadId);
  if (!task) {
    return { ok: false, code: "ERROR", error: "会话不存在" };
  }

  if (task.user_id && task.user_id !== auth.user.id) {
    return { ok: false, code: "ERROR", error: "无权操作该会话" };
  }

  if (!task.pr_number) {
    return { ok: false, code: "ERROR", error: "当前会话尚未关联 Pull Request" };
  }

  try {
    if (getSandboxProvider().name === "e2b") {
      getE2BApiKey();
    }
  } catch (err) {
    return {
      ok: false,
      code: "ERROR",
      error: err instanceof Error ? err.message : "缺少 E2B 沙箱配置",
    };
  }

  let parsedRepo: ReturnType<typeof parseGitHubRepoUrl>;
  try {
    parsedRepo = parseGitHubRepoUrl(`https://github.com/${task.repo_full_name}`);
  } catch (err) {
    return {
      ok: false,
      code: "ERROR",
      error: err instanceof Error ? err.message : "无效的 GitHub 仓库",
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
      error: `仓库 ${parsedRepo.fullName} 未获得 GitHub App 授权，请前往 GitHub 授权后再试`,
    };
  }

  const secrets = [minted.token];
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
      updateTag(conversationCacheTag(threadId));
      return {
        ok: false,
        code: "PR_MERGED",
        prState: "merged",
        prUrl: task.pr_url,
        prNumber: task.pr_number,
        error: message,
      };
    }
    return { ok: false, code: "ERROR", error: message };
  }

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
    updateTag(conversationCacheTag(threadId));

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
      // 检查点未初始化时忽略
    }

    const updatedAt = Date.now();
    const sandboxMeta: SandboxMeta = {
      sandboxId: sandbox.id,
      repoFullName: parsedRepo.fullName,
      baseBranch: resolvedBaseBranch,
      workBranch,
    };

    revalidatePath(`/conversations/${encodeURIComponent(threadId)}`);

    return {
      ok: true,
      prState: "open",
      prUrl: reopenedPr.htmlUrl,
      prNumber: reopenedPr.number,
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
        prState: "open",
        createdAt: task.created_at,
        updatedAt,
      },
      sandboxMeta,
    };
  } catch (err) {
    if (createdSandboxId) {
      await destroySandboxSession(threadId, createdSandboxId).catch(() => {});
    }
    const message = redactSecrets(
      err instanceof Error
        ? err.message
        : "PR 已重新打开，但重新初始化 E2B 沙箱失败",
      secrets
    );
    return { ok: false, code: "ERROR", error: message };
  }
}
