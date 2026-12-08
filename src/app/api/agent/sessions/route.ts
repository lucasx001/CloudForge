import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import {
  cloneRepoInSandbox,
  type GitHubPullRequestState,
  parseGitHubRepoUrl,
} from "@/lib/code-agent/github";
import { inferPrStateFromTaskStatus } from "@/lib/code-agent/pr-lifecycle";
import {
  getAgentTaskById,
  listRecentAgentTasks,
  updateAgentTaskStatus,
  upsertAgentTask,
} from "@/lib/db";
import { mintRepoScopedTokenForUser } from "@/lib/github-app/client";
import { getE2BApiKey } from "@/lib/sandbox/e2b-provider";
import {
  createSandboxSession,
  destroySandboxSession,
  getSandboxProvider,
} from "@/lib/sandbox/registry";
import { redactSecrets } from "@/lib/sandbox/types";
import { getUnifiedAgentGraph } from "@/lib/unified-agent/graph";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SessionRecordDto {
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

function serializeTask(
  row: Awaited<ReturnType<typeof listRecentAgentTasks>>[number]
): SessionRecordDto {
  return {
    id: row.id,
    repoFullName: row.repo_full_name,
    baseBranch: row.base_branch,
    workBranch: row.work_branch,
    sandboxId: row.sandbox_id,
    taskPrompt: row.task_prompt,
    status: row.status,
    activeRunId: row.active_run_id ?? null,
    prUrl: row.pr_url,
    prNumber: row.pr_number,
    prState: inferPrStateFromTaskStatus(row.status, row.pr_number),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function GET() {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json({ sessions: [] });
  }

  const tasks = await listRecentAgentTasks(auth.user.id, 30);
  return NextResponse.json({
    sessions: tasks.map(serializeTask),
  });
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
        emit({
          type: "status",
          phase: "creating_sandbox",
          message: `正在为 ${parsedRepo.fullName} 分配 E2B Firecracker 云端沙箱...`,
        });

        const sandbox = await createSandboxSession(threadId);
        createdSandboxId = sandbox.id;

        if (await isCancelledOrDeleted()) {
          await destroySandboxSession(threadId, createdSandboxId);
          return;
        }

        await updateAgentTaskStatus({
          id: threadId,
          status: "cloning",
          sandboxId: sandbox.id,
          workBranch,
        });

        emit({
          type: "status",
          phase: "cloning",
          sandboxId: sandbox.id,
          message: `正在克隆仓库 ${parsedRepo.fullName} 并切出工作分支 ${workBranch}...`,
        });

        const { resolvedBaseBranch } = await cloneRepoInSandbox({
          session: sandbox,
          repo: parsedRepo,
          baseBranch: requestedBaseBranch ?? undefined,
          workBranch,
          token: minted.token,
        });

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
