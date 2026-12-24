import { revalidateTag } from "next/cache";
import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { getAgentTaskById } from "@cloudforge/db";
import { ensureSessionSandboxForRoute } from "@/lib/sandbox/restore";
import { toSafeErrorMessage } from "@/lib/server/error-response";
import { conversationCacheTag } from "@/lib/server/session-cache";
import { checkAgentTaskOwnership } from "@/lib/server/task-ownership";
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

  // fail-closed：agent_tasks.user_id 可空（用户删除后外键置空），缺失时一律视为无权访问
  const access = checkAgentTaskOwnership(task, auth.user.id, {
    forbidden: "无权访问该会话",
  });
  if (!access.ok) {
    return NextResponse.json(
      { ok: false, error: access.error },
      { status: access.status }
    );
  }
  if (!task) {
    // 仅为 TypeScript 类型收窄，正常不可达（task 为空时上面的归属守卫已返回 404）
    return NextResponse.json(
      { ok: false, error: "会话不存在" },
      { status: 404 }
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
    // 上游（E2B / git）原始错误可能包含仓库 URL、内部主机名或堆栈，返回前统一脱敏
    const safeErr = toSafeErrorMessage(err, "刷新云端沙箱 Diff 失败，请稍后重试");
    return NextResponse.json(
      { ok: false, error: safeErr },
      { status: 500 }
    );
  }
}
