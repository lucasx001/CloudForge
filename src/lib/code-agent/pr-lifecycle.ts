import {
  type GitHubPullRequestState,
  getPullRequestStatus,
  parseGitHubRepoUrl,
} from "@/lib/code-agent/github";
import {
  type AgentTaskRow,
  clearAgentTaskActiveRun,
  updateAgentTaskStatus,
} from "@/lib/db";
import { mintRepoScopedTokenForUser } from "@/lib/github-app/client";
import { destroySandboxSession } from "@/lib/sandbox/registry";
import { cancelTriggerRunSafe } from "@/lib/trigger/server";
import { getUnifiedAgentGraph } from "@/lib/unified-agent/graph";

export interface SyncedPrStateResult {
  prState: GitHubPullRequestState | null;
  prUrl: string | null;
  prNumber: number | null;
  sandboxDestroyed: boolean;
  updatedStatus: string;
}

export function inferPrStateFromTaskStatus(
  status: string,
  prNumber: number | null | undefined
): GitHubPullRequestState | null {
  if (!prNumber) return null;
  if (status === "pr_merged") return "merged";
  if (status === "pr_closed") return "closed";
  return "open";
}

/**
 * 销毁已完成会话（PR merged / closed）关联的 E2B 云端沙箱，并同步清理 DB 与 LangGraph 检查点里的 sandboxId。
 */
export async function finalizeCompletedPrSession(params: {
  task: AgentTaskRow;
  prState: "merged" | "closed";
  sandboxIdHint?: string | null;
}): Promise<boolean> {
  const { task, prState, sandboxIdHint } = params;
  const targetStatus = prState === "merged" ? "pr_merged" : "pr_closed";
  let sandboxId = task.sandbox_id || sandboxIdHint || null;

  if (!sandboxId) {
    try {
      const unifiedGraph = await getUnifiedAgentGraph();
      const snapshot = await unifiedGraph.getState({
        configurable: { thread_id: task.id },
      });
      const maybeId = (snapshot?.values as Record<string, unknown> | undefined)
        ?.sandboxId;
      if (typeof maybeId === "string" && maybeId.trim()) {
        sandboxId = maybeId.trim();
      }
    } catch {
      // 忽略检查点读取异常
    }
  }

  let sandboxDestroyed = false;

  if (task.active_run_id) {
    await cancelTriggerRunSafe(task.active_run_id).catch(() => {});
  }

  if (sandboxId) {
    await destroySandboxSession(task.id, sandboxId).catch(() => {});
    sandboxDestroyed = true;
  }

  await updateAgentTaskStatus({
    id: task.id,
    status: targetStatus,
    sandboxId: null,
  }).catch(() => {});

  if (task.active_run_id) {
    await clearAgentTaskActiveRun({
      id: task.id,
      expectedRunId: task.active_run_id,
      status: targetStatus,
    }).catch(() => {});
  }

  // 同步清空检查点中的 sandboxId，确保 Reopen 后不会误连已销毁的旧沙箱
  if (sandboxDestroyed) {
    try {
      const unifiedGraph = await getUnifiedAgentGraph();
      await unifiedGraph.updateState(
        { configurable: { thread_id: task.id } },
        {
          sandboxId: "",
          sandboxRepoUrl: "",
          workspaceNotedSandboxId: "",
        }
      );
    } catch {
      // 忽略检查点同步异常
    }
  }

  return sandboxDestroyed;
}

/**
 * 实时向 GitHub 查询会话关联 PR 的最新状态（open / merged / closed）：
 * - 若已 merged 或 closed，立即销毁关联 E2B 沙箱并落库 `pr_merged` / `pr_closed`；
 * - 若仍 open（或在 GitHub 上被手动 Reopen），将 DB 状态同步回 `pr_open`。
 */
export async function syncSessionPrState(params: {
  task: AgentTaskRow;
  userId?: string;
  userAccessToken?: string;
  githubToken?: string;
  sandboxIdHint?: string | null;
}): Promise<SyncedPrStateResult> {
  const { task, userId, userAccessToken, sandboxIdHint } = params;

  if (!task.pr_number) {
    return {
      prState: null,
      prUrl: task.pr_url,
      prNumber: null,
      sandboxDestroyed: false,
      updatedStatus: task.status,
    };
  }

  const prNumber = task.pr_number;
  const fallbackState = inferPrStateFromTaskStatus(task.status, prNumber);

  // 已合并的 PR 是不可逆终态：确保沙箱已销毁即可，无需反复请求 GitHub
  if (task.status === "pr_merged" && !task.sandbox_id && !sandboxIdHint) {
    return {
      prState: "merged",
      prUrl: task.pr_url,
      prNumber,
      sandboxDestroyed: false,
      updatedStatus: "pr_merged",
    };
  }

  let repo: ReturnType<typeof parseGitHubRepoUrl>;
  try {
    repo = parseGitHubRepoUrl(task.repo_full_name);
  } catch {
    return {
      prState: fallbackState,
      prUrl: task.pr_url,
      prNumber,
      sandboxDestroyed: false,
      updatedStatus: task.status,
    };
  }

  let token = params.githubToken?.trim() || undefined;
  if (!token && userId && userAccessToken) {
    try {
      const minted = await mintRepoScopedTokenForUser({
        userId,
        userAccessToken,
        owner: repo.owner,
        repo: repo.repo,
      });
      token = minted?.token;
    } catch {
      // 回退到用户 OAuth Token 或公开查询
    }
    if (!token) {
      token = userAccessToken;
    }
  }

  try {
    const info = await getPullRequestStatus({ repo, prNumber, token });

    if (info.state === "merged" || info.state === "closed") {
      const targetStatus = info.state === "merged" ? "pr_merged" : "pr_closed";
      const needsFinalize =
        task.status !== targetStatus ||
        Boolean(task.sandbox_id) ||
        Boolean(sandboxIdHint) ||
        Boolean(task.active_run_id);

      const sandboxDestroyed = needsFinalize
        ? await finalizeCompletedPrSession({
            task,
            prState: info.state,
            sandboxIdHint,
          })
        : false;

      return {
        prState: info.state,
        prUrl: info.htmlUrl || task.pr_url,
        prNumber,
        sandboxDestroyed,
        updatedStatus: targetStatus,
      };
    }

    // PR 在 GitHub 上处于 open 状态：若 DB 之前记为 pr_closed 或旧版 pr_created，同步回 pr_open
    let nextStatus = task.status;
    if (task.status === "pr_closed" || task.status === "pr_created") {
      nextStatus = "pr_open";
      await updateAgentTaskStatus({
        id: task.id,
        status: "pr_open",
      }).catch(() => {});
    }

    return {
      prState: "open",
      prUrl: info.htmlUrl || task.pr_url,
      prNumber,
      sandboxDestroyed: false,
      updatedStatus: nextStatus,
    };
  } catch {
    // GitHub API 临时不可达时优雅回退到 DB 状态
    return {
      prState: fallbackState,
      prUrl: task.pr_url,
      prNumber,
      sandboxDestroyed: false,
      updatedStatus: task.status,
    };
  }
}
