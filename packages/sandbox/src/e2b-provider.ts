import {
  CommandExitError,
  GuestUnresponsiveError,
  NotFoundError,
  Sandbox,
  type SandboxOpts,
} from "e2b";
import {
  type ChangedFileEntry,
  type CreateSandboxOptions,
  type CreateSandboxSnapshotOptions,
  DEFAULT_ATTACHMENTS_DIR,
  DEFAULT_REPO_DIR,
  type DiffSnapshotOptions,
  type ExecOptions,
  type ExecResult,
  MAX_GIT_DIFF_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
  type SandboxAttachmentWriteItem,
  type SandboxDiffSnapshot,
  type SandboxProvider,
  type SandboxSession,
  type SandboxSnapshotResult,
  VIRTUAL_ATTACHMENTS_DIR,
  isSandboxNotFoundError,
  isVirtualAttachmentPath,
  resolveReadableSandboxPath,
  resolveRepoPath,
  resolveSandboxAutoPauseEnabled,
  resolveSandboxTimeoutMs,
  shellQuote,
  truncateOutput,
  truncateUnifiedDiffByFile,
} from "./types";

const DEFAULT_COMMAND_TIMEOUT_MS = 60 * 1000;
const KEEPALIVE_THROTTLE_MS = 2 * 60 * 1000;

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return `${err.name} ${err.message}`.toLowerCase();
  }
  return String(err ?? "").toLowerCase();
}

function isLifecycleUnsupportedError(err: unknown): boolean {
  const msg = getErrorMessage(err);
  if (
    msg.includes("lifecycle") ||
    msg.includes("autoresume") ||
    msg.includes("auto_resume") ||
    msg.includes("ontimeout") ||
    msg.includes("on_timeout") ||
    msg.includes("auto_pause") ||
    msg.includes("autopause")
  ) {
    return true;
  }
  return (
    msg.includes("pause") &&
    (msg.includes("unsupported") ||
      msg.includes("not supported") ||
      msg.includes("not enabled") ||
      msg.includes("plan") ||
      msg.includes("upgrade") ||
      msg.includes("feature"))
  );
}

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
        ...(opts?.envs ? { envs: opts.envs } : {}),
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

  private parseNameStatusOutput(stdout: string): ChangedFileEntry[] {
    if (!stdout.trim()) return [];
    return stdout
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

  /**
   * 解析整个分支相对基准主分支（baseBranch）的基准 Git Ref：
   * 1. 优先使用 CloudForge 在克隆时固定的 `refs/cloudforge/branch-base`（绝不随 push 推进）；
   * 2. 兼容历史存活沙箱：依次尝试与 `origin/<baseBranch>` 的 merge-base、`origin/<baseBranch>`、`origin/HEAD`、`refs/cloudforge/base`、`HEAD`。
   */
  private async resolveBranchBaseRef(baseBranch?: string): Promise<string> {
    const cleanBase = baseBranch?.trim() || "";
    const baseBranchClause = cleanBase
      ? [
          `elif git rev-parse --verify --quiet ${shellQuote(`refs/remotes/origin/${cleanBase}`)} >/dev/null; then`,
          `  MB=$(git merge-base ${shellQuote(`refs/remotes/origin/${cleanBase}`)} HEAD 2>/dev/null || true);`,
          `  if [ -n "$MB" ]; then echo "$MB"; else echo ${shellQuote(`refs/remotes/origin/${cleanBase}`)}; fi;`,
        ].join(" ")
      : "";

    const resolveCmd = [
      'if git rev-parse --verify --quiet refs/cloudforge/branch-base >/dev/null; then echo "refs/cloudforge/branch-base";',
      baseBranchClause,
      'elif git rev-parse --verify --quiet refs/remotes/origin/HEAD >/dev/null; then',
      '  MB=$(git merge-base refs/remotes/origin/HEAD HEAD 2>/dev/null || true);',
      '  if [ -n "$MB" ]; then echo "$MB"; else echo "refs/remotes/origin/HEAD"; fi;',
      'elif git rev-parse --verify --quiet refs/cloudforge/base >/dev/null; then echo "refs/cloudforge/base";',
      'else',
      '  FIRST_REMOTE=$(git for-each-ref --count=1 --format="%(refname)" refs/remotes/origin/ 2>/dev/null || true);',
      '  if [ -n "$FIRST_REMOTE" ]; then echo "$FIRST_REMOTE";',
      '  elif git rev-parse --verify --quiet HEAD >/dev/null; then echo "HEAD";',
      '  fi;',
      'fi',
    ]
      .filter(Boolean)
      .join(" ");

    const res = await this.exec(resolveCmd, {
      cwd: this.repoDir,
      timeoutMs: 10_000,
    });
    if (res.exitCode !== 0) return "";
    return res.stdout.trim();
  }

  /**
   * 解析最近一次推送到远端工作分支的基准 Git Ref（用于统计未推送 commit 与沙箱恢复补丁）：
   * 1. 优先使用 `refs/cloudforge/pushed`（随 push 推进）；
   * 2. 回退到历史 `refs/cloudforge/base`、`@{u}`、`refs/remotes/origin/<workBranch>`、`refs/cloudforge/branch-base`、`HEAD`。
   */
  private async resolvePushedBaseRef(workBranch?: string): Promise<string> {
    const cleanWork = workBranch?.trim() || "";
    const workBranchClause = cleanWork
      ? `elif git rev-parse --verify --quiet ${shellQuote(`refs/remotes/origin/${cleanWork}`)} >/dev/null; then echo ${shellQuote(`refs/remotes/origin/${cleanWork}`)};`
      : "";

    const resolveCmd = [
      'if git rev-parse --verify --quiet refs/cloudforge/pushed >/dev/null; then echo "refs/cloudforge/pushed";',
      'elif git rev-parse --verify --quiet refs/cloudforge/base >/dev/null; then echo "refs/cloudforge/base";',
      'elif git rev-parse --verify --quiet @{u} >/dev/null; then echo "@{u}";',
      workBranchClause,
      'elif git rev-parse --verify --quiet refs/cloudforge/branch-base >/dev/null; then echo "refs/cloudforge/branch-base";',
      'elif git rev-parse --verify --quiet HEAD >/dev/null; then echo "HEAD";',
      'fi',
    ]
      .filter(Boolean)
      .join(" ");

    const res = await this.exec(resolveCmd, {
      cwd: this.repoDir,
      timeoutMs: 10_000,
    });
    if (res.exitCode !== 0) return "";
    return res.stdout.trim();
  }

  private async countCommitsSince(ref: string): Promise<number> {
    if (!ref || ref === "HEAD") return 0;
    const res = await this.exec(
      `git rev-list --count ${shellQuote(`${ref}..HEAD`)} 2>/dev/null || echo 0`,
      { cwd: this.repoDir, timeoutMs: 10_000 }
    );
    const parsed = Number.parseInt(res.stdout.trim(), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  private async getChangedFilesSinceRef(ref: string): Promise<ChangedFileEntry[]> {
    if (ref) {
      const diffRes = await this.exec(
        `git -c core.quotepath=false diff --name-status --no-renames ${shellQuote(ref)}`,
        {
          cwd: this.repoDir,
          timeoutMs: 15_000,
          maxOutputChars: 100_000,
        }
      );
      if (diffRes.exitCode === 0) {
        return this.parseNameStatusOutput(diffRes.stdout);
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

  private async getUnifiedDiffSinceRef(ref: string): Promise<string> {
    let diffRes: ExecResult | null = null;
    if (ref) {
      diffRes = await this.exec(
        `git -c core.quotepath=false diff ${shellQuote(ref)} --no-color`,
        {
          cwd: this.repoDir,
          timeoutMs: 20_000,
          maxOutputChars: Infinity,
        }
      );
    }
    if (!diffRes || diffRes.exitCode !== 0) {
      diffRes = await this.exec(
        "git -c core.quotepath=false diff HEAD --no-color",
        {
          cwd: this.repoDir,
          timeoutMs: 20_000,
          maxOutputChars: Infinity,
        }
      );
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

  async getDiffSnapshot(
    opts?: DiffSnapshotOptions
  ): Promise<SandboxDiffSnapshot> {
    // 标记新增未追踪文件的路径意图，使 `git diff` 同时覆盖工作区修改与新建文件
    await this.exec("git add -N .", { cwd: this.repoDir, timeoutMs: 15_000 });

    const [branchBaseRef, pushedBaseRef] = await Promise.all([
      this.resolveBranchBaseRef(opts?.baseBranch),
      this.resolvePushedBaseRef(opts?.workBranch),
    ]);

    const [
      localChangedFiles,
      localDiff,
      branchCommitCount,
      unpushedCommitCount,
      sameBranchBaseAsHead,
    ] = await Promise.all([
      this.getChangedFilesSinceRef("HEAD"),
      this.getUnifiedDiffSinceRef("HEAD"),
      this.countCommitsSince(branchBaseRef),
      this.countCommitsSince(pushedBaseRef),
      branchBaseRef && branchBaseRef !== "HEAD"
        ? this.exec(
            `[ "$(git rev-parse --verify --quiet HEAD 2>/dev/null)" = "$(git rev-parse --verify --quiet ${shellQuote(branchBaseRef)} 2>/dev/null)" ] && echo 1 || echo 0`,
            { cwd: this.repoDir, timeoutMs: 8_000 }
          ).then((r) => r.stdout.trim() === "1")
        : Promise.resolve(true),
    ]);

    let branchChangedFiles = localChangedFiles;
    let branchDiff = localDiff;
    if (
      branchBaseRef &&
      branchBaseRef !== "HEAD" &&
      (branchCommitCount > 0 || !sameBranchBaseAsHead)
    ) {
      [branchChangedFiles, branchDiff] = await Promise.all([
        this.getChangedFilesSinceRef(branchBaseRef),
        this.getUnifiedDiffSinceRef(branchBaseRef),
      ]);
    }

    let unpushedDiff = localDiff;
    if (unpushedCommitCount > 0 && pushedBaseRef && pushedBaseRef !== "HEAD") {
      if (pushedBaseRef === branchBaseRef) {
        unpushedDiff = branchDiff;
      } else {
        unpushedDiff = await this.getUnifiedDiffSinceRef(pushedBaseRef);
      }
    }

    return {
      localChangedFiles,
      localDiff,
      branchChangedFiles,
      branchDiff,
      unpushedCommitCount,
      branchCommitCount,
      unpushedDiff,
    };
  }

  async getChangedFiles(): Promise<ChangedFileEntry[]> {
    await this.exec("git add -N .", { cwd: this.repoDir, timeoutMs: 15_000 });
    return this.getChangedFilesSinceRef("HEAD");
  }

  async getGitDiff(): Promise<string> {
    await this.exec("git add -N .", { cwd: this.repoDir, timeoutMs: 15_000 });
    return this.getUnifiedDiffSinceRef("HEAD");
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

  async pause(): Promise<void> {
    if (this.killed) return;
    try {
      await this.sandbox.pause();
    } catch (err) {
      if (err instanceof NotFoundError || isSandboxNotFoundError(err)) {
        return;
      }
      const msg = getErrorMessage(err);
      if (msg.includes("already paused") || msg.includes("is paused")) {
        return;
      }
      throw err;
    }
  }

  async createSnapshot(
    opts?: CreateSandboxSnapshotOptions
  ): Promise<SandboxSnapshotResult> {
    const requestedMode = opts?.mode ?? "filesystem";
    const baseOpts = opts?.name ? { name: opts.name } : {};

    let info;
    try {
      info = await this.sandbox.createSnapshot({
        ...baseOpts,
        mode: requestedMode,
      });
    } catch (err) {
      const msg = getErrorMessage(err);
      const statusCode =
        typeof (err as { statusCode?: unknown })?.statusCode === "number"
          ? (err as { statusCode: number }).statusCode
          : undefined;
      if (
        requestedMode === "filesystem" &&
        msg.includes("snapshot_filesystem_only_disabled") &&
        (statusCode === undefined || statusCode === 400)
      ) {
        info = await this.sandbox.createSnapshot({
          ...baseOpts,
          mode: "full",
        });
      } else {
        throw err;
      }
    }

    return {
      snapshotId: info.snapshotId,
      names: info.names ?? [],
    };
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
    const template = opts?.template?.trim() || getE2BTemplate();
    const autoPause = opts?.autoPause ?? resolveSandboxAutoPauseEnabled();

    const baseCreateOpts: SandboxOpts = {
      apiKey,
      timeoutMs: opts?.timeoutMs ?? resolveSandboxTimeoutMs(),
      metadata: opts?.metadata,
    };
    const createOpts: SandboxOpts = autoPause
      ? {
          ...baseCreateOpts,
          lifecycle: { onTimeout: "pause", autoResume: true },
        }
      : baseCreateOpts;

    const createWithOpts = (options: SandboxOpts) =>
      template
        ? Sandbox.create(template, options)
        : Sandbox.create(options);

    let sandbox: Sandbox;
    try {
      sandbox = await createWithOpts(createOpts);
    } catch (err) {
      if (autoPause && isLifecycleUnsupportedError(err)) {
        console.warn(
          "[e2b-provider] lifecycle/auto-pause unsupported, falling back without lifecycle:",
          err instanceof Error ? err.message : err
        );
        sandbox = await createWithOpts(baseCreateOpts);
      } else {
        throw err;
      }
    }

    return new E2BSandboxSession(sandbox, DEFAULT_REPO_DIR);
  }

  async connect(sandboxId: string): Promise<SandboxSession> {
    const apiKey = getE2BApiKey();
    const timeoutMs = resolveSandboxTimeoutMs();
    try {
      const sandbox = await Sandbox.connect(sandboxId, {
        apiKey,
        timeoutMs,
      });
      return new E2BSandboxSession(sandbox, DEFAULT_REPO_DIR);
    } catch (err) {
      const msg = getErrorMessage(err);
      if (
        err instanceof GuestUnresponsiveError ||
        msg.includes("sandbox_snapshot_guest_agent_unresponsive") ||
        msg.includes("guestunresponsiveerror")
      ) {
        const sandbox = await Sandbox.connect(sandboxId, {
          apiKey,
          timeoutMs,
          onResume: { action: "reboot" },
        });
        return new E2BSandboxSession(sandbox, DEFAULT_REPO_DIR);
      }
      throw err;
    }
  }

  async deleteSnapshot(snapshotId: string): Promise<boolean> {
    const trimmed = snapshotId.trim();
    if (!trimmed) return false;
    try {
      return await Sandbox.deleteSnapshot(trimmed, {
        apiKey: getE2BApiKey(),
      });
    } catch (err) {
      if (
        err instanceof NotFoundError ||
        isSandboxNotFoundError(err) ||
        getErrorMessage(err).includes("not found") ||
        (err as { statusCode?: number })?.statusCode === 404
      ) {
        return false;
      }
      throw err;
    }
  }
}
