import { CommandExitError, Sandbox } from "e2b";
import {
  type ChangedFileEntry,
  type CreateSandboxOptions,
  DEFAULT_ATTACHMENTS_DIR,
  DEFAULT_REPO_DIR,
  type ExecOptions,
  type ExecResult,
  MAX_GIT_DIFF_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
  type SandboxAttachmentWriteItem,
  type SandboxProvider,
  type SandboxSession,
  VIRTUAL_ATTACHMENTS_DIR,
  isVirtualAttachmentPath,
  resolveReadableSandboxPath,
  resolveRepoPath,
  resolveSandboxTimeoutMs,
  shellQuote,
  truncateOutput,
  truncateUnifiedDiffByFile,
} from "@/lib/sandbox/types";

const DEFAULT_COMMAND_TIMEOUT_MS = 60 * 1000;
const KEEPALIVE_THROTTLE_MS = 2 * 60 * 1000;

export function getE2BApiKey(): string {
  const apiKey = process.env.E2B_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "未配置 E2B_API_KEY。请前往 https://e2b.dev/dashboard 免费获取（含 $100 额度），并在 .env.local 中配置 E2B_API_KEY=e2b_..."
    );
  }
  return apiKey;
}

/**
 * 可选：自定义 E2B 沙箱模板名称或 ID（如 `cloudforge-sandbox`）。
 * E2B 默认 base 模板仅 512MB 内存，运行 tsc / next build 等容易 OOM；
 * 可通过 `bun run e2b:build-template` 构建 4GB+ 内存模板并在 Vercel 与 Trigger.dev 同时配置 E2B_TEMPLATE。
 */
function getE2BTemplate(): string | undefined {
  return process.env.E2B_TEMPLATE?.trim() || undefined;
}

class E2BSandboxSession implements SandboxSession {
  readonly id: string;
  readonly repoDir: string;
  readonly attachmentsDir: string;
  private readonly sandbox: Sandbox;
  private killed = false;
  private lastKeepAliveAt = Date.now();

  constructor(
    sandbox: Sandbox,
    repoDir = DEFAULT_REPO_DIR,
    attachmentsDir = DEFAULT_ATTACHMENTS_DIR
  ) {
    this.sandbox = sandbox;
    this.id = sandbox.sandboxId;
    this.repoDir = repoDir;
    this.attachmentsDir = attachmentsDir;
  }

  async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
    const cwd = opts?.cwd ?? this.repoDir;
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const maxOutputChars = opts?.maxOutputChars ?? MAX_TOOL_OUTPUT_CHARS;

    try {
      const result = await this.sandbox.commands.run(command, {
        cwd,
        timeoutMs,
        onStdout: opts?.onStdout,
        onStderr: opts?.onStderr,
      });

      return {
        stdout: truncateOutput(result.stdout ?? "", maxOutputChars),
        stderr: truncateOutput(result.stderr ?? "", maxOutputChars),
        exitCode: result.exitCode ?? 0,
      };
    } catch (err) {
      // E2B 在命令退出码非 0 时会抛出 CommandExitError，将其转为结构化结果供 Agent 自我纠错
      if (err instanceof CommandExitError) {
        return {
          stdout: truncateOutput(err.stdout ?? "", maxOutputChars),
          stderr: truncateOutput(err.stderr ?? err.message ?? "", maxOutputChars),
          exitCode: err.exitCode ?? 1,
        };
      }
      throw err;
    }
  }

  async readFile(relativePath: string): Promise<string> {
    const { absPath } = resolveReadableSandboxPath(
      this.repoDir,
      relativePath,
      this.attachmentsDir
    );
    return this.sandbox.files.read(absPath);
  }

  async writeFile(relativePath: string, content: string): Promise<void> {
    if (isVirtualAttachmentPath(relativePath)) {
      throw new Error(
        `禁止修改只读附件隔离目录 (${VIRTUAL_ATTACHMENTS_DIR})。如需将该文件纳入项目提交，请写入仓库相对路径。`
      );
    }
    const absPath = resolveRepoPath(this.repoDir, relativePath);
    await this.sandbox.files.write(absPath, content);
  }

  async listFiles(relativeDir = ".", maxDepth = 4): Promise<string[]> {
    const { absPath: targetDir, isAttachment } = resolveReadableSandboxPath(
      this.repoDir,
      relativeDir,
      this.attachmentsDir
    );
    const safeDepth = Math.max(1, Math.min(maxDepth, 6));
    const cmd = [
      "if [ -d",
      shellQuote(targetDir),
      "]; then find",
      shellQuote(targetDir),
      `-maxdepth ${safeDepth}`,
      "\\( -name node_modules -o -name .git -o -name .next -o -name dist -o -name __pycache__ -o -name .venv \\) -prune -o",
      "-type f -print; fi",
    ].join(" ");

    const result = await this.exec(cmd, { cwd: this.repoDir, timeoutMs: 15_000 });
    const repoPrefix = `${this.repoDir.replace(/\/$/, "")}/`;
    const attachPrefix = `${this.attachmentsDir.replace(/\/$/, "")}/`;

    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        if (isAttachment && line.startsWith(attachPrefix)) {
          return `${VIRTUAL_ATTACHMENTS_DIR}/${line.slice(attachPrefix.length)}`;
        }
        return line.startsWith(repoPrefix)
          ? line.slice(repoPrefix.length)
          : line;
      })
      .sort()
      .slice(0, 300);
  }

  async listExistingAttachmentFiles(): Promise<Set<string>> {
    const cmd = `if [ -d ${shellQuote(this.attachmentsDir)} ]; then ls -1 ${shellQuote(this.attachmentsDir)}; fi`;
    const res = await this.exec(cmd, {
      cwd: this.repoDir,
      timeoutMs: 8_000,
    });
    if (res.exitCode !== 0 || !res.stdout.trim()) {
      return new Set();
    }
    return new Set(
      res.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
    );
  }

  async syncAttachments(items: SandboxAttachmentWriteItem[]): Promise<void> {
    if (items.length === 0) return;

    const entries: Array<{ path: string; data: Uint8Array | string }> = [];
    for (const item of items) {
      const { absPath } = resolveReadableSandboxPath(
        this.repoDir,
        `${VIRTUAL_ATTACHMENTS_DIR}/${item.sandboxRelPath}`,
        this.attachmentsDir
      );
      entries.push({
        path: absPath,
        data: item.bytes,
      });

      if (item.extractedText && item.extractedText.trim()) {
        entries.push({
          path: `${absPath}.extracted.txt`,
          data: item.extractedText,
        });
      }
    }

    if (entries.length > 0) {
      await this.sandbox.files.write(entries);
    }
  }

  /**
   * 解析用于计算未推送代码变更的基准 Git Ref：
   * 1. 优先使用 CloudForge 在克隆/推送时维护的 `refs/cloudforge/base`；
   * 2. 兼容历史存活沙箱：依次回退到 `@{u}`、`refs/remotes/origin/HEAD`、`refs/remotes/origin/*` 首个远端分支、`HEAD`；
   * 3. 这样即便 Agent 在 `run_command` 中执行了本地 `git commit`，仍能完整检测所有领先远端的未推送改动。
   */
  private async resolveDiffBaseRef(): Promise<string> {
    const resolveCmd = [
      'if git rev-parse --verify --quiet refs/cloudforge/base >/dev/null; then echo "refs/cloudforge/base";',
      'elif git rev-parse --verify --quiet @{u} >/dev/null; then echo "@{u}";',
      'elif git rev-parse --verify --quiet refs/remotes/origin/HEAD >/dev/null; then echo "refs/remotes/origin/HEAD";',
      'else',
      '  FIRST_REMOTE=$(git for-each-ref --count=1 --format="%(refname)" refs/remotes/origin/ 2>/dev/null || true);',
      '  if [ -n "$FIRST_REMOTE" ]; then echo "$FIRST_REMOTE";',
      '  elif git rev-parse --verify --quiet HEAD >/dev/null; then echo "HEAD";',
      '  fi;',
      'fi',
    ].join(" ");

    const res = await this.exec(resolveCmd, {
      cwd: this.repoDir,
      timeoutMs: 10_000,
    });
    if (res.exitCode !== 0) return "";
    return res.stdout.trim();
  }

  async getChangedFiles(): Promise<ChangedFileEntry[]> {
    // 标记新增未追踪文件的路径意图，使 `git diff` 同时覆盖工作区改动、新增文件与本地未推送 commit
    await this.exec("git add -N .", { cwd: this.repoDir, timeoutMs: 15_000 });
    const baseRef = await this.resolveDiffBaseRef();

    if (baseRef) {
      const diffRes = await this.exec(
        `git -c core.quotepath=false diff --name-status --no-renames ${shellQuote(baseRef)}`,
        {
          cwd: this.repoDir,
          timeoutMs: 15_000,
          maxOutputChars: 100_000,
        }
      );
      if (diffRes.exitCode === 0) {
        if (!diffRes.stdout.trim()) {
          return [];
        }
        return diffRes.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => {
            const parts = line.split("\t");
            const rawStatus = (parts[0] ?? "M").trim();
            const filePath = (parts[parts.length - 1] ?? "").trim();
            return {
              status: rawStatus.slice(0, 2) || "M",
              path: filePath,
            };
          })
          .filter((entry) => Boolean(entry.path));
      }
    }

    const result = await this.exec(
      "git -c core.quotepath=false status --porcelain",
      {
        cwd: this.repoDir,
        timeoutMs: 15_000,
        maxOutputChars: 100_000,
      }
    );
    if (result.exitCode !== 0 || !result.stdout.trim()) {
      return [];
    }

    return result.stdout
      .split(/\r?\n/)
      .filter((line) => line.length >= 4)
      .map((line) => ({
        status: line.slice(0, 2).trim() || "M",
        path: line.slice(3).trim(),
      }));
  }

  async getGitDiff(): Promise<string> {
    // 使用 git add -N 暂存新文件的路径意图（不修改内容），使新建文件也能包含在 unified diff 中
    await this.exec("git add -N .", { cwd: this.repoDir, timeoutMs: 15_000 });
    const baseRef = await this.resolveDiffBaseRef();

    // 优先基于推送基准 ref 生成完整 Unified Diff（同时覆盖本地未推送 commit + 工作区改动 + 新增文件）
    let diffRes: ExecResult | null = null;
    if (baseRef) {
      diffRes = await this.exec(
        `git -c core.quotepath=false diff ${shellQuote(baseRef)} --no-color`,
        {
          cwd: this.repoDir,
          timeoutMs: 20_000,
          maxOutputChars: Infinity,
        }
      );
    }
    if (!diffRes || diffRes.exitCode !== 0) {
      diffRes = await this.exec("git -c core.quotepath=false diff HEAD --no-color", {
        cwd: this.repoDir,
        timeoutMs: 20_000,
        maxOutputChars: Infinity,
      });
    }
    if (diffRes.exitCode !== 0) {
      diffRes = await this.exec("git -c core.quotepath=false diff --no-color", {
        cwd: this.repoDir,
        timeoutMs: 20_000,
        maxOutputChars: Infinity,
      });
    }
    return truncateUnifiedDiffByFile(diffRes.stdout.trim(), MAX_GIT_DIFF_CHARS);
  }

  async keepAlive(
    timeoutMs?: number,
    opts?: { force?: boolean }
  ): Promise<void> {
    if (this.killed) {
      throw new Error("The sandbox was killed or reached its timeout.");
    }
    const now = Date.now();
    if (!opts?.force && now - this.lastKeepAliveAt < KEEPALIVE_THROTTLE_MS) {
      return;
    }
    await this.sandbox.setTimeout(timeoutMs ?? resolveSandboxTimeoutMs(), {
      requestTimeoutMs: 10_000,
    });
    this.lastKeepAliveAt = Date.now();
  }

  async kill(): Promise<void> {
    if (this.killed) return;
    this.killed = true;
    try {
      await this.sandbox.kill();
    } catch {
      // 沙箱可能已过期销毁，忽略清理报错
    }
  }
}

export class E2BSandboxProvider implements SandboxProvider {
  readonly name = "e2b";

  async create(opts?: CreateSandboxOptions): Promise<SandboxSession> {
    const apiKey = getE2BApiKey();
    const template = getE2BTemplate();
    const createOpts = {
      apiKey,
      timeoutMs: opts?.timeoutMs ?? resolveSandboxTimeoutMs(),
      metadata: opts?.metadata,
    };
    const sandbox = template
      ? await Sandbox.create(template, createOpts)
      : await Sandbox.create(createOpts);
    return new E2BSandboxSession(sandbox, DEFAULT_REPO_DIR);
  }

  async connect(sandboxId: string): Promise<SandboxSession> {
    const apiKey = getE2BApiKey();
    const sandbox = await Sandbox.connect(sandboxId, {
      apiKey,
      timeoutMs: resolveSandboxTimeoutMs(),
    });
    return new E2BSandboxSession(sandbox, DEFAULT_REPO_DIR);
  }
}
