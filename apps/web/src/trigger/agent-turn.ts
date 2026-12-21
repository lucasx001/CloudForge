import { Command } from "@langchain/langgraph";
import { logger, task } from "@trigger.dev/sdk";
import { getValidGitHubUserAccessToken } from "@/lib/auth/user-token";
import { parseGitHubRepoUrl } from "@/lib/code-agent/github";
import { createUnifiedAgentUiStream } from "@/lib/code-agent/ui-stream";
import {
  clearAgentTaskActiveRun,
  getAgentTaskById,
  updateAgentTaskStatus,
} from "@cloudforge/db";
import { mintRepoScopedTokenForUser } from "@/lib/github-app/client";
import { resolveLlmModel } from "@cloudforge/llm/registry";
import {
  type AgentResumePayload,
  getUnifiedAgentGraph,
} from "@/lib/unified-agent/graph";
import { agentUiStream } from "@/trigger/streams";

export const AGENT_TURN_TASK_ID = "cloudforge-agent-turn" as const;

/**
 * 会话「仍在运行中」的 status 集合。
 * worker 收尾兜底逻辑只允许改写这些残留态，绝不覆盖 ui-stream 已写好的终态
 * （awaiting_* / pr_open / ready / stopped / failed），避免破坏既有状态机。
 */
const STUCK_RUNNING_STATUSES: ReadonlySet<string> = new Set([
  "running",
  "initializing",
  "cloning",
]);

export type AgentTurnTaskPayload =
  | {
      kind: "stream";
      threadId: string;
      userId: string;
      model: string;
      turnInput: string;
      slashCommand: "none" | "plan" | "subagent" | "compact";
      repoUrl: string;
      baseBranch?: string;
      attachmentIds?: string[];
    }
  | {
      kind: "resume";
      threadId: string;
      userId: string;
      model: string;
      resumePayload: AgentResumePayload;
    };

async function mintEphemeralGitHubTokenInWorker(params: {
  userId: string;
  repoUrl: string;
}): Promise<{ token?: string; authMode: "github_app" | "public" }> {
  const userAccessToken = await getValidGitHubUserAccessToken(params.userId);
  if (!userAccessToken) {
    return { authMode: "public" };
  }

  try {
    const parsed = parseGitHubRepoUrl(params.repoUrl);
    const minted = await mintRepoScopedTokenForUser({
      userId: params.userId,
      userAccessToken,
      owner: parsed.owner,
      repo: parsed.repo,
    });
    if (minted) {
      return { token: minted.token, authMode: "github_app" };
    }
  } catch (err) {
    logger.warn("Failed to mint ephemeral GitHub installation token in worker", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return { authMode: "public" };
}

export const cloudforgeAgentTurnTask = task({
  id: AGENT_TURN_TASK_ID,
  maxDuration: 1800,
  retry: {
    maxAttempts: 1,
  },
  // 配合触发时的 `concurrencyKey: threadId`，确保同一会话严格串行执行，不同会话可并行
  queue: {
    concurrencyLimit: 1,
  },
  run: async (payload: AgentTurnTaskPayload, { ctx, signal }) => {
    const runId = ctx.run.id;
    const model = resolveLlmModel(payload.model);

    logger.info("Starting CloudForge LangGraph turn", {
      runId,
      threadId: payload.threadId,
      kind: payload.kind,
      model,
    });

    // 安全不变量：绝不通过 Trigger.dev payload 传递 GitHub Token，而是在 Worker 内存即时签发
    let githubToken: string | undefined;
    let authMode: "github_app" | "public" = "public";

    if (payload.kind === "stream") {
      const minted = await mintEphemeralGitHubTokenInWorker({
        userId: payload.userId,
        repoUrl: payload.repoUrl,
      });
      githubToken = minted.token;
      authMode = minted.authMode;
    } else if (
      payload.resumePayload.action !== "finish" &&
      payload.resumePayload.action !== "cancel_plan"
    ) {
      let repoUrl = "";
      try {
        const unifiedGraph = await getUnifiedAgentGraph();
        const snapshot = await unifiedGraph.getState({
          configurable: { thread_id: payload.threadId },
        });
        if (typeof snapshot.values?.repoUrl === "string" && snapshot.values.repoUrl) {
          repoUrl = snapshot.values.repoUrl;
        }
      } catch {
        // 回退到 agent_tasks 记录的仓库地址
      }
      if (!repoUrl) {
        const taskRow = await getAgentTaskById(payload.threadId);
        if (taskRow?.repo_full_name) {
          repoUrl = `https://github.com/${taskRow.repo_full_name}`;
        }
      }
      if (repoUrl) {
        const minted = await mintEphemeralGitHubTokenInWorker({
          userId: payload.userId,
          repoUrl,
        });
        githubToken = minted.token;
        authMode = minted.authMode;
      }
    }

    const graphInput =
      payload.kind === "stream"
        ? {
            turnInput: payload.turnInput,
            slashCommand: payload.slashCommand,
            repoUrl: payload.repoUrl,
            ...(payload.baseBranch ? { baseBranch: payload.baseBranch } : {}),
            ...(payload.attachmentIds && payload.attachmentIds.length > 0
              ? { turnAttachmentIds: payload.attachmentIds }
              : {}),
          }
        : new Command({ resume: payload.resumePayload });

    let fatalError: Error | null = null;

    try {
      const uiStream = createUnifiedAgentUiStream({
        signal,
        runId,
        threadId: payload.threadId,
        model,
        githubToken,
        authMode,
        input: graphInput,
        onFatalError: (err) => {
          fatalError = err;
        },
      });

      const { waitUntilComplete } = agentUiStream.pipe(uiStream, { signal });
      await waitUntilComplete();

      if (fatalError) {
        throw fatalError;
      }

      return {
        ok: true,
        threadId: payload.threadId,
        kind: payload.kind,
      };
    } finally {
      // 兜底确保不会遗留卡死的 active_run_id，并把「worker 早于 ui-stream 失败」时
      // 残留在运行态的 status 收敛到终态，避免前端无限轮询与缓存永不命中。
      try {
        const row = await getAgentTaskById(payload.threadId);
        const isStuckInRunning = Boolean(
          row && STUCK_RUNNING_STATUSES.has(row.status)
        );
        const fallbackStatus = fatalError ? "failed" : "ready";

        if (row && row.active_run_id === runId) {
          // 本 Run 仍持有记账：清账，并在需要时一并写终态（单条原子更新）
          await clearAgentTaskActiveRun({
            id: payload.threadId,
            expectedRunId: runId,
            ...(isStuckInRunning ? { status: fallbackStatus } : {}),
          });
        } else if (isStuckInRunning) {
          // 记账已被其它路径清理（ui-stream/取消/GET 自愈）：只收敛残留的运行态 status。
          // 注意这里不能用 clearAgentTaskActiveRun —— 它会无条件把 active_run_id 置空，
          // 可能误清另一个并发 Run 的记账，因此改用只改 status 的 updateAgentTaskStatus。
          await updateAgentTaskStatus({
            id: payload.threadId,
            status: fallbackStatus,
          });
        }
      } catch {
        // 兜底清理本身失败时不影响 Run 结束语义
      }
    }
  },
  onCancel: async ({ payload, ctx }) => {
    logger.warn("Agent turn cancelled", {
      runId: ctx.run.id,
      threadId: payload.threadId,
      kind: payload.kind,
    });
    await clearAgentTaskActiveRun({
      id: payload.threadId,
      expectedRunId: ctx.run.id,
      status: "stopped",
    }).catch(() => {});
  },
});
