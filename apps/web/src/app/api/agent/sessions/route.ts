import { NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedUser } from "@/lib/auth/session";
import {
  type GitHubPullRequestState,
  parseGitHubRepoUrl,
} from "@/lib/code-agent/github";
import {
  getAgentTaskById,
  updateAgentTaskStatus,
  upsertAgentTask,
} from "@cloudforge/db";
import { mintRepoScopedTokenForUser } from "@/lib/github-app/client";
import { getE2BApiKey } from "@cloudforge/sandbox/e2b-provider";
import {
  SESSION_CANCELLED_MARKER,
  isSessionCancelledError,
  provisionRepoSandbox,
} from "@/lib/sandbox/env-snapshot";
import {
  destroySandboxSession,
  getSandboxProvider,
} from "@cloudforge/sandbox/registry";
import { redactSecrets } from "@cloudforge/sandbox/types";
import { checkAgentTaskOwnership } from "@/lib/server/task-ownership";
import { getUnifiedAgentGraph } from "@/lib/unified-agent/graph";

export const maxDuration = 300;

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SAFE_BRANCH_REGEX = /^[A-Za-z0-9._/-]+$/;

/**
 * 基准分支名必须是安全的 git ref 片段：禁止以 `-` / `/` 开头（避免被当作命令行选项）、
 * 禁止 `..`、禁止以 `/` 或 `.lock` 结尾（避免拒绝服务式非法 ref）。
 */
function isSafeBaseBranch(value: string): boolean {
  if (!SAFE_BRANCH_REGEX.test(value)) return false;
  if (value.startsWith("-") || value.startsWith("/")) return false;
  if (value.includes("..")) return false;
  if (value.endsWith("/") || value.endsWith(".lock")) return false;
  return true;
}

const createSessionBodySchema = z.object({
  /** 缺省时由服务端生成新 UUID；一旦提供必须是合法 UUID，不再静默丢弃 */
  id: z
    .string()
    .trim()
    .regex(UUID_REGEX, "会话 ID 必须是合法的 UUID")
    .optional(),
  repoFullName: z
    .string()
    .trim()
    .min(1, "请先选择一个已通过 GitHub 授权的仓库")
    .max(200, "仓库名不能超过 200 个字符"),
  baseBranch: z
    .string()
    .trim()
    .max(200, "基准分支名不能超过 200 个字符")
    .refine(isSafeBaseBranch, "基准分支名不合法")
    .optional(),
});

interface SessionRecordDto {
  id: string;
  repoFullName: string;
  baseBranch: string | null;
  workBranch: string | null;
  sandboxId: string | null;
  taskPrompt: string;
  status: string;
  activeRunId: string | null;
  prUrl: string | null;
  prNumber: number | null;
  prState: GitHubPullRequestState | null;
  createdAt: number;
  updatedAt: number;
}

export async function POST(req: Request) {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json(
      { error: "请先通过 GitHub 登录并授权允许访问的仓库" },
      { status: 401 }
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return NextResponse.json(
      { error: "请求体必须是合法的 JSON" },
      { status: 400 }
    );
  }

  const parsedBody = createSessionBodySchema.safeParse(rawBody);
  if (!parsedBody.success) {
    return NextResponse.json(
      { error: parsedBody.error.issues[0]?.message ?? "请求参数不合法" },
      { status: 400 }
    );
  }

  const threadId = parsedBody.data.id ?? crypto.randomUUID();
  const requestedBaseBranch = parsedBody.data.baseBranch ?? null;

  let parsedRepo: ReturnType<typeof parseGitHubRepoUrl>;
  try {
    parsedRepo = parseGitHubRepoUrl(parsedBody.data.repoFullName);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "无效的 GitHub 仓库名" },
      { status: 400 }
    );
  }

  // 归属与冲突校验：threadId 会暴露在会话 URL 中，必须在建记录 / 分配沙箱前
  // 确认该会话属于当前用户且仓库一致，否则他人可借已知 threadId 劫持受害者会话。
  const existingTask = await getAgentTaskById(threadId);
  if (existingTask) {
    const access = checkAgentTaskOwnership(existingTask, auth.user.id);
    if (!access.ok) {
      return NextResponse.json(
        { error: access.error },
        { status: access.status }
      );
    }
    if (
      (existingTask.repo_full_name ?? "").toLowerCase() !==
      parsedRepo.fullName.toLowerCase()
    ) {
      return NextResponse.json(
        {
          error: `该会话已绑定仓库 ${existingTask.repo_full_name}，不允许改绑到其它仓库，请新建会话`,
        },
        { status: 409 }
      );
    }
    if (existingTask.active_run_id) {
      return NextResponse.json(
        { error: "该会话正在执行 Agent 任务，请等待当前任务结束后再重试" },
        { status: 409 }
      );
    }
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
        error: `仓库 ${parsedRepo.fullName} 尚未通过 GitHub App 授权，请先前往 GitHub 授权该仓库后再新建会话`,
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

  const shortId = threadId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "task";
  const workBranch = `codex/${shortId}`;

  const secrets = [
    minted.token,
    encodeURIComponent(minted.token),
    process.env.E2B_API_KEY,
    process.env.GITHUB_APP_CLIENT_SECRET,
  ];

  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (event: Record<string, unknown>) => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          // 流已关闭时忽略
        }
      };

      const isCancelledOrDeleted = async (): Promise<boolean> => {
        if (req.signal.aborted) return true;
        const row = await getAgentTaskById(threadId);
        return row === null;
      };

      let createdSandboxId: string | null = null;
      const now = Date.now();

      try {
        await upsertAgentTask({
          id: threadId,
          userId: auth.user.id,
          repoFullName: parsedRepo.fullName,
          baseBranch: requestedBaseBranch,
          workBranch,
          taskPrompt: "新会话",
          status: "initializing",
        });

        const initialSession: SessionRecordDto = {
          id: threadId,
          repoFullName: parsedRepo.fullName,
          baseBranch: requestedBaseBranch,
          workBranch,
          sandboxId: null,
          taskPrompt: "新会话",
          status: "initializing",
          activeRunId: null,
          prUrl: null,
          prNumber: null,
          prState: null,
          createdAt: now,
          updatedAt: now,
        };

        emit({ type: "created", session: initialSession });

        const { session: sandbox, resolvedBaseBranch } =
          await provisionRepoSandbox({
            threadId,
            repo: parsedRepo,
            baseBranch: requestedBaseBranch ?? undefined,
            workBranch,
            token: minted.token,
            warmupSnapshot: true,
            // 取消信号向下透传：客户端断开后立即中止后续克隆 / 安装 / 建快照，避免沙箱空转到 E2B 超时
            signal: req.signal,
            onSandboxCreated: async (sandboxId) => {
              createdSandboxId = sandboxId;
              if (await isCancelledOrDeleted()) {
                throw new Error(SESSION_CANCELLED_MARKER);
              }
              await updateAgentTaskStatus({
                id: threadId,
                status: "cloning",
                sandboxId,
                workBranch,
              });
            },
            onStatus: (phase, message) => {
              if (req.signal.aborted) {
                throw new Error(SESSION_CANCELLED_MARKER);
              }
              emit({
                type: "status",
                phase,
                ...(createdSandboxId ? { sandboxId: createdSandboxId } : {}),
                message,
              });
            },
          });

        createdSandboxId = sandbox.id;

        if (await isCancelledOrDeleted()) {
          await destroySandboxSession(threadId, createdSandboxId);
          return;
        }

        const unifiedGraph = await getUnifiedAgentGraph();
        await unifiedGraph.updateState(
          { configurable: { thread_id: threadId } },
          {
            repoUrl: parsedRepo.htmlUrl,
            repoFullName: parsedRepo.fullName,
            baseBranch: resolvedBaseBranch,
            workBranch,
            sandboxId: sandbox.id,
            sandboxRepoUrl: parsedRepo.cloneUrl,
          }
        );

        await updateAgentTaskStatus({
          id: threadId,
          status: "ready",
          baseBranch: resolvedBaseBranch,
          workBranch,
          sandboxId: sandbox.id,
        });

        const readySession: SessionRecordDto = {
          ...initialSession,
          baseBranch: resolvedBaseBranch,
          workBranch,
          sandboxId: sandbox.id,
          status: "ready",
          updatedAt: Date.now(),
        };

        emit({
          type: "ready",
          session: readySession,
          sandboxMeta: {
            sandboxId: sandbox.id,
            repoFullName: parsedRepo.fullName,
            baseBranch: resolvedBaseBranch,
            workBranch,
          },
        });
      } catch (err) {
        if (createdSandboxId) {
          await destroySandboxSession(threadId, createdSandboxId).catch(
            () => {}
          );
        }
        if (
          isSessionCancelledError(err) ||
          (await isCancelledOrDeleted().catch(() => false))
        ) {
          return;
        }
        const safeErr = redactSecrets(
          err instanceof Error ? err.message : "初始化云端沙箱失败",
          secrets
        );
        await updateAgentTaskStatus({
          id: threadId,
          status: "failed",
        }).catch(() => {});
        emit({ type: "error", error: safeErr });
      } finally {
        try {
          controller.close();
        } catch {
          // 忽略重复关闭
        }
      }
    },
  });

  return new Response(stream, {
    status: 201,
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
