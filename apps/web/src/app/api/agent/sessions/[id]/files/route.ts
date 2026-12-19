import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { getAgentTaskById } from "@cloudforge/db";
import { ensureSessionSandboxForRoute } from "@/lib/sandbox/restore";
import { resolveRepoPath, shellQuote } from "@cloudforge/sandbox/types";

export const maxDuration = 120;

interface RouteContext {
  params: Promise<{ id: string }>;
}

const MAX_TREE_FILES = 2500;
const MAX_PREVIEW_BYTES = 512 * 1024;

export async function GET(req: Request, context: RouteContext) {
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
      { ok: false, error: "无权访问该会话的仓库文件" },
      { status: 403 }
    );
  }

  if (task.status === "pr_merged" || task.status === "pr_closed") {
    return NextResponse.json(
      {
        ok: false,
        error:
          task.status === "pr_merged"
            ? "该会话关联的 PR 已合并，云端沙箱已销毁"
            : "该会话关联的 PR 已关闭且沙箱已销毁，请先 Reopen PR 以恢复沙箱",
      },
      { status: 410 }
    );
  }

  if (task.status === "initializing" || task.status === "cloning") {
    return NextResponse.json(
      {
        ok: false,
        error: "云端沙箱正在初始化克隆仓库，请稍候完成后再浏览文件",
      },
      { status: 409 }
    );
  }

  let ensured: Awaited<ReturnType<typeof ensureSessionSandboxForRoute>>;
  try {
    ensured = await ensureSessionSandboxForRoute({
      threadId,
      task,
      auth,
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
  const { session, recreated, sandboxMeta } = ensured;

  const url = new URL(req.url);
  const requestedPath = url.searchParams.get("path")?.trim();

  // 模式 A：读取指定文件内容
  if (requestedPath) {
    let absPath: string;
    try {
      absPath = resolveRepoPath(session.repoDir, requestedPath);
    } catch (err) {
      return NextResponse.json(
        {
          ok: false,
          error: err instanceof Error ? err.message : "非法的文件路径",
        },
        { status: 400 }
      );
    }

    try {
      const quotedPath = shellQuote(absPath);
      // 一次 exec 同时获取文件字节数与前 8KB 的 NUL 字节计数（与 Git 判定二进制的启发式一致；
      // 不能使用 `grep -q $'\x00'`，因为 NUL 在 C 参数中会被截断为空串导致匹配所有文本文件）
      const probeRes = await session.exec(
        `if [ -f ${quotedPath} ]; then size=$(wc -c < ${quotedPath}); nul=$(head -c 8192 ${quotedPath} | LC_ALL=C tr -cd '\\000' | wc -c); printf '%s:%s\\n' "$size" "$nul"; else echo "__NOT_FILE__"; fi`,
        { cwd: session.repoDir, timeoutMs: 10_000 }
      );
      const probeText = probeRes.stdout.trim();
      if (probeText === "__NOT_FILE__") {
        return NextResponse.json(
          { ok: false, error: `文件不存在：${requestedPath}` },
          { status: 404 }
        );
      }

      const [rawSize = "0", rawNul = "0"] = probeText.split(":");
      const sizeBytes = Number.parseInt(rawSize.trim(), 10) || 0;
      const nulCount = Number.parseInt(rawNul.trim(), 10) || 0;

      if (nulCount > 0) {
        return NextResponse.json({
          ok: true,
          path: requestedPath,
          content: "",
          sizeBytes,
          lineCount: 0,
          isBinary: true,
          truncated: false,
          recreated,
          sandboxMeta,
        });
      }

      let content: string;
      let truncated = false;
      if (sizeBytes > MAX_PREVIEW_BYTES) {
        const headRes = await session.exec(
          `head -c ${MAX_PREVIEW_BYTES} ${shellQuote(absPath)}`,
          {
            cwd: session.repoDir,
            timeoutMs: 15_000,
            maxOutputChars: Infinity,
          }
        );
        content = headRes.stdout;
        truncated = true;
      } else {
        content = await session.readFile(requestedPath);
      }

      const lineCount = content ? content.split(/\r?\n/).length : 0;

      return NextResponse.json({
        ok: true,
        path: requestedPath,
        content,
        sizeBytes,
        lineCount,
        isBinary: false,
        truncated,
        recreated,
        sandboxMeta,
      });
    } catch (err) {
      return NextResponse.json(
        {
          ok: false,
          error:
            err instanceof Error
              ? err.message
              : `读取文件失败：${requestedPath}`,
        },
        { status: 500 }
      );
    }
  }

  // 模式 B：列出完整仓库文件树（排除 .git / node_modules / 构建缓存目录）
  try {
    const cmd = [
      "find",
      shellQuote(session.repoDir),
      "-maxdepth 10",
      "\\( -name node_modules -o -name .git -o -name .next -o -name dist -o -name build -o -name __pycache__ -o -name .venv -o -name .turbo \\) -prune -o",
      "-type f -print",
      `| sort | head -n ${MAX_TREE_FILES + 1}`,
    ].join(" ");

    const res = await session.exec(cmd, {
      cwd: session.repoDir,
      timeoutMs: 20_000,
      maxOutputChars: Infinity,
    });

    const prefix = `${session.repoDir.replace(/\/$/, "")}/`;
    const allLines = res.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) =>
        line.startsWith(prefix) ? line.slice(prefix.length) : line
      );

    const truncated = allLines.length > MAX_TREE_FILES;
    const files = truncated ? allLines.slice(0, MAX_TREE_FILES) : allLines;

    return NextResponse.json({
      ok: true,
      repoFullName: task.repo_full_name,
      sandboxId: session.id,
      sandboxMeta,
      recreated,
      files,
      truncated,
    });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error:
          err instanceof Error ? err.message : "获取仓库文件树失败，请稍后重试",
      },
      { status: 500 }
    );
  }
}
