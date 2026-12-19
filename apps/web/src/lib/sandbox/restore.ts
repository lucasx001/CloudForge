import { revalidateTag } from "next/cache";
import type { AuthenticatedContext } from "@/lib/auth/session";
import { parseGitHubRepoUrl } from "@/lib/code-agent/github";
import { type AgentTaskRow, updateAgentTaskStatus } from "@cloudforge/db";
import { mintRepoScopedTokenForUser } from "@/lib/github-app/client";
import { getE2BApiKey } from "@cloudforge/sandbox/e2b-provider";
import { provisionRepoSandbox } from "@/lib/sandbox/env-snapshot";
import {
  evictSandboxSession,
  getOrConnectSandboxSession,
  getSandboxProvider,
} from "@cloudforge/sandbox/registry";
import {
  type SandboxSession,
  isSandboxNotFoundError,
  redactSecrets,
} from "@cloudforge/sandbox/types";
import { conversationCacheTag } from "@/lib/server/session-cache";
import { getUnifiedAgentGraph } from "@/lib/unified-agent/graph";
import type { SandboxMeta } from "@/lib/shared/session-types";

const RESTORE_PATCH_FILENAME = ".cloudforge-route-restore.patch";

export interface EnsureRouteSandboxResult {
  session: SandboxSession;
  recreated: boolean;
  diffRestored: boolean;
  hadSavedDiff: boolean;
  sandboxMeta: SandboxMeta;
}

const inFlightRestores = new Map<string, Promise<EnsureRouteSandboxResult>>();

async function applyDiffPatchInSandbox(
  session: SandboxSession,
  diff: string
): Promise<boolean> {
  const normalized = diff.trim();
  if (!normalized) return true;

  try {
    await session.writeFile(RESTORE_PATCH_FILENAME, `${normalized}\n`);
    const res = await session.exec(
      `git apply --whitespace=nowarn ${RESTORE_PATCH_FILENAME}`,
      { cwd: session.repoDir, timeoutMs: 20_000 }
    );
    return res.exitCode === 0;
  } catch {
    return false;
  } finally {
    await session
      .exec(`rm -f ${RESTORE_PATCH_FILENAME}`, {
        cwd: session.repoDir,
        timeoutMs: 8_000,
      })
      .catch(() => {});
  }
}

async function readCheckpointSandboxContext(threadId: string): Promise<{
  sandboxId: string | null;
  baseBranch: string | null;
  workBranch: string | null;
  diff: string;
  unpushedDiff: string;
  hasState: boolean;
}> {
  try {
    const unifiedGraph = await getUnifiedAgentGraph();
    const snapshot = await unifiedGraph.getState({
      configurable: { thread_id: threadId },
    });
    const values = (snapshot?.values ?? {}) as Record<string, unknown>;
    return {
      sandboxId:
        typeof values.sandboxId === "string" && values.sandboxId.trim()
          ? values.sandboxId.trim()
          : null,
      baseBranch:
        typeof values.baseBranch === "string" && values.baseBranch.trim()
          ? values.baseBranch.trim()
          : null,
      workBranch:
        typeof values.workBranch === "string" && values.workBranch.trim()
          ? values.workBranch.trim()
          : null,
      diff: typeof values.diff === "string" ? values.diff : "",
      unpushedDiff:
        typeof values.unpushedDiff === "string" ? values.unpushedDiff : "",
      hasState: Object.keys(values).length > 0,
    };
  } catch {
    return {
      sandboxId: null,
      baseBranch: null,
      workBranch: null,
      diff: "",
      unpushedDiff: "",
      hasState: false,
    };
  }
}

async function tryConnectLiveSandbox(
  threadId: string,
  candidateIds: string[]
): Promise<SandboxSession | null> {
  const uniqueIds = Array.from(new Set(candidateIds.filter(Boolean)));
  for (const candidateId of uniqueIds) {
    try {
      const existing = await getOrConnectSandboxSession(threadId, candidateId, {
        forceKeepAlive: true,
      });
      const probe = await existing.exec("pwd", { timeoutMs: 8_000 });
      if (probe.exitCode === 0) {
        return existing;
      }
      evictSandboxSession(threadId);
    } catch (err) {
      evictSandboxSession(threadId);
      if (!isSandboxNotFoundError(err)) {
        // 非 404 异常（如网络短暂抖动），若无其他候选则交由上层抛出
        if (candidateId === uniqueIds[uniqueIds.length - 1]) {
          throw err;
        }
      }
    }
  }
  return null;
}

/**
 * 为 API 路由（仓库文件浏览、手动 Commit & Push）获取可用的 E2B 沙箱：
 * - 若原沙箱仍存活，直接复用并顺延超时；
 * - 若原沙箱因空闲超时已被 E2B 释放，自动重建沙箱、克隆仓库分支、回放检查点保存的 Unified Diff，
 *   并将新 sandboxId 持久化回 PostgreSQL 与 LangGraph 检查点（对同一 threadId 并发去重，避免重复建机）。
 */
export async function ensureSessionSandboxForRoute(params: {
  threadId: string;
  task: AgentTaskRow;
  auth: AuthenticatedContext;
  githubToken?: string;
}): Promise<EnsureRouteSandboxResult> {
  const { threadId, task, auth } = params;

  const existingPromise = inFlightRestores.get(threadId);
  if (existingPromise) {
    return existingPromise;
  }

  const runPromise = (async (): Promise<EnsureRouteSandboxResult> => {
    const repo = parseGitHubRepoUrl(`https://github.com/${task.repo_full_name}`);
    const checkpoint = await readCheckpointSandboxContext(threadId);

    const baseBranch =
      task.base_branch?.trim() || checkpoint.baseBranch || "main";
    const shortId = threadId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "task";
    const workBranch =
      task.work_branch?.trim() || checkpoint.workBranch || `codex/${shortId}`;

    // 1. 优先复用已有存活沙箱（同时兼容 DB 与检查点中的 sandboxId）
    const candidateIds = [
      task.sandbox_id?.trim() || "",
      checkpoint.sandboxId || "",
    ];
    const liveExisting = await tryConnectLiveSandbox(threadId, candidateIds);
    if (liveExisting) {
      const patchToRestore =
        checkpoint.unpushedDiff.trim() || checkpoint.diff.trim();
      return {
        session: liveExisting,
        recreated: false,
        diffRestored: true,
        hadSavedDiff: Boolean(patchToRestore),
        sandboxMeta: {
          sandboxId: liveExisting.id,
          repoFullName: repo.fullName,
          baseBranch,
          workBranch,
        },
      };
    }

    // 2. 原沙箱已释放或不存在：校验 E2B 与 GitHub App 凭证后自动重建
    if (getSandboxProvider().name === "e2b") {
      getE2BApiKey();
    }

    let token = params.githubToken?.trim() || "";
    if (!token) {
      const minted = await mintRepoScopedTokenForUser({
        userId: auth.user.id,
        userAccessToken: auth.userAccessToken,
        owner: repo.owner,
        repo: repo.repo,
      });
      if (!minted) {
        throw new Error(
          `仓库 ${repo.fullName} 未获得 GitHub App 授权，无法自动重建云端沙箱。请先在 GitHub 授权该仓库。`
        );
      }
      token = minted.token;
    }

    const secrets = [token, encodeURIComponent(token)];
    let session: SandboxSession | null = null;

    try {
      // 优先尝试拉取远端已推送的 workBranch（即使尚未创建 PR 也能完整恢复已推送提交）；若远端不存在会自动回退克隆 baseBranch
      const preferWorkBranch = Boolean(workBranch);
      const provisioned = await provisionRepoSandbox({
        threadId,
        repo,
        baseBranch,
        workBranch,
        preferWorkBranch,
        token,
        warmupSnapshot: false,
      });
      session = provisioned.session;
      const { resolvedBaseBranch } = provisioned;

      const patchToRestore =
        checkpoint.unpushedDiff.trim() || checkpoint.diff.trim();
      const hadSavedDiff = Boolean(patchToRestore);
      const diffRestored = hadSavedDiff
        ? await applyDiffPatchInSandbox(session, patchToRestore)
        : true;

      // 3. 将新 sandboxId 持久化到 PostgreSQL 与 LangGraph 检查点，确保后续请求直接复用
      const nextStatus =
        task.status === "failed" ? "ready" : task.status || "ready";
      await updateAgentTaskStatus({
        id: threadId,
        status: nextStatus,
        baseBranch: resolvedBaseBranch,
        workBranch,
        sandboxId: session.id,
      }).catch((err) => {
        console.warn("[ensureSessionSandboxForRoute] Failed to update DB:", err);
      });

      if (checkpoint.hasState) {
        try {
          const unifiedGraph = await getUnifiedAgentGraph();
          await unifiedGraph.updateState(
            { configurable: { thread_id: threadId } },
            {
              sandboxId: session.id,
              sandboxRepoUrl: repo.cloneUrl,
              baseBranch: resolvedBaseBranch,
              workBranch,
            }
          );
        } catch (err) {
          console.warn(
            "[ensureSessionSandboxForRoute] Failed to update checkpoint:",
            err
          );
        }
      }

      try {
        revalidateTag(conversationCacheTag(threadId), { expire: 0 });
      } catch {
        // 忽略非 Next 请求上下文中的 revalidateTag 异常
      }

      return {
        session,
        recreated: true,
        diffRestored,
        hadSavedDiff,
        sandboxMeta: {
          sandboxId: session.id,
          repoFullName: repo.fullName,
          baseBranch: resolvedBaseBranch,
          workBranch,
        },
      };
    } catch (err) {
      if (session) {
        evictSandboxSession(threadId);
        await session.kill().catch(() => {});
      }
      const safeMsg = redactSecrets(
        err instanceof Error ? err.message : "自动重建云端沙箱失败",
        secrets
      );
      throw new Error(safeMsg);
    }
  })();

  inFlightRestores.set(threadId, runPromise);
  try {
    return await runPromise;
  } finally {
    if (inFlightRestores.get(threadId) === runPromise) {
      inFlightRestores.delete(threadId);
    }
  }
}
