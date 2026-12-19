import { revalidateTag } from "next/cache";
import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { getAgentTaskById } from "@cloudforge/db";
import { ensureSessionSandboxForRoute } from "@/lib/sandbox/restore";
import { conversationCacheTag } from "@/lib/server/session-cache";
import { getUnifiedAgentGraph } from "@/lib/unified-agent/graph";

export const maxDuration = 60;

interface RouteContext {
  params: Promise<{ id: string }>;
}

/**
 * 实时读取云端沙箱中的双视图 Git Diff（待提交本地变更 vs 整个分支相对主分支变更）并同步到检查点。
 */
export async function GET(_req: Request, context: RouteContext) {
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

  const task = await getAgentTaskById(threadId);
  if (!task) {
    return NextResponse.json(
      { ok: false, error: "会话不存在" },
      { status: 404 }
    );
  }

  if (task.user_id && task.user_id !== auth.user.id) {
    return NextResponse.json(
      { ok: false, error: "无权访问该会话" },
      { status: 403 }
    );
  }

  if (task.status === "pr_merged" || task.status === "pr_closed") {
    return NextResponse.json(
      { ok: false, error: "该会话关联的 PR 已结束，云端沙箱已销毁" },
      { status: 409 }
    );
  }

  try {
    const ensured = await ensureSessionSandboxForRoute({
      threadId,
      task,
      auth,
    });
    const { session, sandboxMeta, recreated } = ensured;
    const snap = await session.getDiffSnapshot({
      baseBranch: sandboxMeta.baseBranch,
      workBranch: sandboxMeta.workBranch,
    });

    try {
      const unifiedGraph = await getUnifiedAgentGraph();
      await unifiedGraph.updateState(
        { configurable: { thread_id: threadId } },
        {
          changedFiles: snap.localChangedFiles,
          diff: snap.localDiff,
          branchChangedFiles: snap.branchChangedFiles,
          branchDiff: snap.branchDiff,
          unpushedCommitCount: snap.unpushedCommitCount,
          branchCommitCount: snap.branchCommitCount,
          unpushedDiff: snap.unpushedDiff,
        }
      );
    } catch {
      // 检查点未初始化时忽略
    }

    revalidateTag(conversationCacheTag(threadId), { expire: 0 });

    return NextResponse.json({
      ok: true,
      changedFiles: snap.localChangedFiles,
      diff: snap.localDiff,
      branchChangedFiles: snap.branchChangedFiles,
      branchDiff: snap.branchDiff,
      unpushedCommitCount: snap.unpushedCommitCount,
      branchCommitCount: snap.branchCommitCount,
      sandboxMeta,
      recreated,
    });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error:
          err instanceof Error
            ? err.message
            : "刷新云端沙箱 Diff 失败，请稍后重试",
      },
      { status: 500 }
    );
  }
}
