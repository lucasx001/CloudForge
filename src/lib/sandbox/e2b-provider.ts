import { CommandExitError, Sandbox } from "e2b";
import {
  type ChangedFileEntry,
  type CreateSandboxOptions,
  DEFAULT_REPO_DIR,
  type ExecOptions,
  type ExecResult,
  type SandboxProvider,
  type SandboxSession,
  resolveRepoPath,
  resolveSandboxTimeoutMs,
  shellQuote,
  truncateOutput,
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

class E2BSandboxSession implements SandboxSession {
  readonly id: string;
  readonly repoDir: string;
  private readonly sandbox: Sandbox;
  private killed = false;
  private lastKeepAliveAt = Date.now();

  constructor(sandbox: Sandbox, repoDir = DEFAULT_REPO_DIR) {
    this.sandbox = sandbox;
    this.id = sandbox.sandboxId;
    this.repoDir = repoDir;
  }

  async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
    const cwd = opts?.cwd ?? this.repoDir;
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;

    try {
      const result = await this.sandbox.commands.run(command, {
        cwd,
        timeoutMs,
        onStdout: opts?.onStdout,
        onStderr: opts?.onStderr,
      });

      return {
        stdout: truncateOutput(result.stdout ?? ""),
        stderr: truncateOutput(result.stderr ?? ""),
        exitCode: result.exitCode ?? 0,
      };
    } catch (err) {
      // E2B 在命令退出码非 0 时会抛出 CommandExitError，将其转为结构化结果供 Agent 自我纠错
      if (err instanceof CommandExitError) {
        return {
          stdout: truncateOutput(err.stdout ?? ""),
          stderr: truncateOutput(err.stderr ?? err.message ?? ""),
          exitCode: err.exitCode ?? 1,
        };
      }
      throw err;
    }
  }

  async readFile(relativePath: string): Promise<string> {
    const absPath = resolveRepoPath(this.repoDir, relativePath);
    return this.sandbox.files.read(absPath);
  }

  async writeFile(relativePath: string, content: string): Promise<void> {
    const absPath = resolveRepoPath(this.repoDir, relativePath);
    await this.sandbox.files.write(absPath, content);
  }

  async listFiles(relativeDir = ".", maxDepth = 4): Promise<string[]> {
    const targetDir = resolveRepoPath(this.repoDir, relativeDir);
    const safeDepth = Math.max(1, Math.min(maxDepth, 6));
    const cmd = [
      "find",
      shellQuote(targetDir),
      `-maxdepth ${safeDepth}`,
      "\\( -name node_modules -o -name .git -o -name .next -o -name dist -o -name __pycache__ -o -name .venv \\) -prune -o",
      "-type f -print",
    ].join(" ");

    const result = await this.exec(cmd, { cwd: this.repoDir, timeoutMs: 15_000 });
    const prefix = `${this.repoDir.replace(/\/$/, "")}/`;

    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => (line.startsWith(prefix) ? line.slice(prefix.length) : line))
      .sort()
      .slice(0, 300);
  }

  async getChangedFiles(): Promise<ChangedFileEntry[]> {
    const result = await this.exec("git status --porcelain", {
      cwd: this.repoDir,
      timeoutMs: 15_000,
    });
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
    const diffRes = await this.exec("git diff --no-color", {
      cwd: this.repoDir,
      timeoutMs: 20_000,
    });
    return diffRes.stdout.trim();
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

  async isAlive(): Promise<boolean> {
    if (this.killed) return false;
    try {
      return await this.sandbox.isRunning({ requestTimeoutMs: 8_000 });
    } catch {
      return false;
    }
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
    const sandbox = await Sandbox.create({
      apiKey,
      timeoutMs: opts?.timeoutMs ?? resolveSandboxTimeoutMs(),
      metadata: opts?.metadata,
    });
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
