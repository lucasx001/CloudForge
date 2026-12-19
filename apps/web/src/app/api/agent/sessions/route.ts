import { NextResponse } from "next/server";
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
import { provisionRepoSandbox } from "@/lib/sandbox/env-snapshot";
import {
  destroySandboxSession,
  getSandboxProvider,
} from "@cloudforge/sandbox/registry";
import { redactSecrets } from "@cloudforge/sandbox/types";
import { getUnifiedAgentGraph } from "@/lib/unified-agent/graph";

export const maxDuration = 300;

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

interface CreateSessionBody {
  id?: string;
  repoFullName?: string;
  baseBranch?: string;
}

export async function POST(req: Request) {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json(
      { error: "请先通过 GitHub 登录并授权允许访问的仓库" },
      { status: 401 }
    );
  }

  let body: CreateSessionBody;
  try {
    body = (await req.json()) as CreateSessionBody;
  } catch {
    return NextResponse.json(
      { error: "请求体必须是合法的 JSON" },
      { status: 400 }
    );
  }

  const rawRepo = body.repoFullName?.trim() ?? "";
  if (!rawRepo) {
    return NextResponse.json(
      { error: "请先选择一个已通过 GitHub 授权的仓库" },
      { status: 400 }
    );
  }

  let parsedRepo: ReturnType<typeof parseGitHubRepoUrl>;
  try {
    parsedRepo = parseGitHubRepoUrl(rawRepo);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "无效的 GitHub 仓库名" },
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

  const candidateId = body.id?.trim();
  const threadId =
    candidateId && UUID_REGEX.test(candidateId)
      ? candidateId
      : crypto.randomUUID();
  const shortId = threadId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "task";
  const workBranch = `codex/${shortId}`;
  const requestedBaseBranch = body.baseBranch?.trim() || null;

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

        const CANCELLED_MARKER = "__CLOUDFORGE_SESSION_CANCELLED__";
        const { session: sandbox, resolvedBaseBranch } =
          await provisionRepoSandbox({
            threadId,
            repo: parsedRepo,
            baseBranch: requestedBaseBranch ?? undefined,
            workBranch,
            token: minted.token,
            warmupSnapshot: true,
            onSandboxCreated: async (sandboxId) => {
              createdSandboxId = sandboxId;
              if (await isCancelledOrDeleted()) {
                throw new Error(CANCELLED_MARKER);
              }
              await updateAgentTaskStatus({
                id: threadId,
                status: "cloning",
                sandboxId,
                workBranch,
              });
            },
            onStatus: (phase, message) => {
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
          (err instanceof Error && err.message.includes("__CLOUDFORGE_SESSION_CANCELLED__")) ||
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
