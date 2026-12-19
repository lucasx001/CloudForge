import path from "node:path";

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  /**
   * 仅作用于本次命令执行的临时环境变量（如瞬时 Git HTTP Auth，绝不落盘）。
   */
  envs?: Record<string, string>;
  /**
   * 限制 stdout / stderr 的截断字符数；默认使用 MAX_TOOL_OUTPUT_CHARS（12,000）。
   * 传 `Infinity` 或 `0` 表示不截断（用于 git diff 等结构化输出）。
   */
  maxOutputChars?: number;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ChangedFileEntry {
  status: string;
  path: string;
}

export interface SandboxDiffSnapshot {
  /** 待提交的本地工作区变更（工作区 + 暂存区 + 未追踪新文件，对比 HEAD） */
  localChangedFiles: ChangedFileEntry[];
  localDiff: string;
  /** 整个工作分支相对基准主分支（baseBranch）的全部变更（包含已提交、未推送与本地工作区改动） */
  branchChangedFiles: ChangedFileEntry[];
  branchDiff: string;
  /** 本地领先远端工作分支（尚未 git push）的提交数 */
  unpushedCommitCount: number;
  /** 当前工作分支领先基准主分支（baseBranch）的提交数 */
  branchCommitCount: number;
  /** 相对上次推送点的未推送补丁（用于沙箱过期重建回放，避免重复应用已推送提交） */
  unpushedDiff: string;
}

export interface DiffSnapshotOptions {
  baseBranch?: string;
  workBranch?: string;
}

export interface SandboxAttachmentWriteItem {
  sandboxRelPath: string;
  bytes: Uint8Array;
  extractedText?: string | null;
}

export interface CreateSandboxSnapshotOptions {
  name?: string;
  mode?: "filesystem" | "full";
}

export interface SandboxSnapshotResult {
  snapshotId: string;
  names: string[];
}

export interface SandboxSession {
  readonly id: string;
  readonly repoDir: string;
  readonly attachmentsDir: string;
  exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
  readFile(relativePath: string): Promise<string>;
  writeFile(relativePath: string, content: string): Promise<void>;
  listFiles(relativeDir?: string, maxDepth?: number): Promise<string[]>;
  listExistingAttachmentFiles(): Promise<Set<string>>;
  syncAttachments(items: SandboxAttachmentWriteItem[]): Promise<void>;
  getChangedFiles(): Promise<ChangedFileEntry[]>;
  getGitDiff(): Promise<string>;
  getDiffSnapshot(opts?: DiffSnapshotOptions): Promise<SandboxDiffSnapshot>;
  keepAlive(timeoutMs?: number, opts?: { force?: boolean }): Promise<void>;
  pause(): Promise<void>;
  createSnapshot(opts?: CreateSandboxSnapshotOptions): Promise<SandboxSnapshotResult>;
  kill(): Promise<void>;
}

export interface CreateSandboxOptions {
  timeoutMs?: number;
  metadata?: Record<string, string>;
  template?: string;
  autoPause?: boolean;
}

export interface SandboxProvider {
  readonly name: string;
  create(opts?: CreateSandboxOptions): Promise<SandboxSession>;
  connect(sandboxId: string): Promise<SandboxSession>;
  deleteSnapshot?(snapshotId: string): Promise<boolean>;
}

export const DEFAULT_REPO_DIR = "/home/user/repo";
export const DEFAULT_ATTACHMENTS_DIR = "/home/user/.cloudforge/attachments";
export const VIRTUAL_ATTACHMENTS_DIR = ".attachments";
export const MAX_TOOL_OUTPUT_CHARS = 12_000;
// Unified Diff 上限 400KB（远低于 Trigger.dev Realtime Stream 单条记录限制，且按文件边界截断不破坏 patch 结构）
export const MAX_GIT_DIFF_CHARS = 400_000;
const DEFAULT_SANDBOX_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * 解析云端沙箱单次存活超时时间（默认 30 分钟，可通过 E2B_SANDBOX_TIMEOUT_MS 覆盖，范围 5~60 分钟以兼容 E2B Hobby 账号上限）。
 */
export function resolveSandboxTimeoutMs(): number {
  const raw = process.env.E2B_SANDBOX_TIMEOUT_MS?.trim();
  if (!raw) return DEFAULT_SANDBOX_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_SANDBOX_TIMEOUT_MS;
  return Math.min(Math.max(parsed, 5 * 60 * 1000), 60 * 60 * 1000);
}

/**
 * 解析是否启用 E2B 沙箱超时自动暂停与自动恢复（默认开启，除非显式设为 "false" 或 "0"）。
 */
export function resolveSandboxAutoPauseEnabled(): boolean {
  const raw = process.env.E2B_AUTO_PAUSE?.trim().toLowerCase();
  return raw !== "false" && raw !== "0";
}

/**
 * 判断异常是否表示远端沙箱已被销毁、超时释放或不存在。
 */
export function isSandboxNotFoundError(err: unknown): boolean {
  const message =
    err instanceof Error
      ? `${err.name} ${err.message}`.toLowerCase()
      : String(err ?? "").toLowerCase();

  return (
    message.includes("sandbox was not found") ||
    message.includes("sandbox not found") ||
    message.includes("sandbox could not be reached") ||
    message.includes("was killed or reached its timeout") ||
    message.includes("may have been killed") ||
    message.includes("reached its timeout") ||
    message.includes("connection to it was lost") ||
    message.includes("[unavailable]") ||
    message.includes("http 503") ||
    message.includes("notfounderror") ||
    message.includes("找不到 threadid=")
  );
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * 将相对路径安全解析到沙箱仓库目录内，防止 `../` 路径穿越读取或修改沙箱敏感文件。
 */
export function resolveRepoPath(repoDir: string, relativePath: string): string {
  const normalizedBase = path.posix.resolve(repoDir);
  const cleaned = relativePath.trim().replace(/\\/g, "/");
  if (!cleaned || cleaned === "." || cleaned === "./") {
    return normalizedBase;
  }

  const candidate = cleaned.startsWith("/")
    ? path.posix.resolve(cleaned)
    : path.posix.resolve(normalizedBase, cleaned);

  if (
    candidate !== normalizedBase &&
    !candidate.startsWith(`${normalizedBase}/`)
  ) {
    throw new Error(`路径越界：只允许访问仓库目录内的文件 (${relativePath})`);
  }

  return candidate;
}

export function isVirtualAttachmentPath(rawPath: string): boolean {
  const cleaned = rawPath.trim().replace(/\\/g, "/");
  return (
    cleaned === VIRTUAL_ATTACHMENTS_DIR ||
    cleaned === `./${VIRTUAL_ATTACHMENTS_DIR}` ||
    cleaned.startsWith(`${VIRTUAL_ATTACHMENTS_DIR}/`) ||
    cleaned.startsWith(`./${VIRTUAL_ATTACHMENTS_DIR}/`) ||
    cleaned === DEFAULT_ATTACHMENTS_DIR ||
    cleaned.startsWith(`${DEFAULT_ATTACHMENTS_DIR}/`)
  );
}

/**
 * 只读工具（read_file / search_code / list_files）专用路径解析：
 * - 允许访问 `.attachments/...`（映射到仓库目录外的 `/home/user/.cloudforge/attachments`），同时阻断 `../` 越界
 * - 其余路径继续严格限制在 `repoDir` 内
 * - 写工具（write_file / edit_file）绝不调用此函数，保持 `.attachments` 只读且不污染 Git
 */
export function resolveReadableSandboxPath(
  repoDir: string,
  relativePath: string,
  attachmentsDir = DEFAULT_ATTACHMENTS_DIR
): { absPath: string; isAttachment: boolean } {
  const cleaned = relativePath.trim().replace(/\\/g, "/");
  const normalizedAttachBase = path.posix.resolve(attachmentsDir);

  if (
    cleaned === VIRTUAL_ATTACHMENTS_DIR ||
    cleaned === `./${VIRTUAL_ATTACHMENTS_DIR}` ||
    cleaned === normalizedAttachBase
  ) {
    return { absPath: normalizedAttachBase, isAttachment: true };
  }

  let attachSubPath: string | null = null;
  if (cleaned.startsWith(`${VIRTUAL_ATTACHMENTS_DIR}/`)) {
    attachSubPath = cleaned.slice(VIRTUAL_ATTACHMENTS_DIR.length + 1);
  } else if (cleaned.startsWith(`./${VIRTUAL_ATTACHMENTS_DIR}/`)) {
    attachSubPath = cleaned.slice(VIRTUAL_ATTACHMENTS_DIR.length + 3);
  } else if (cleaned.startsWith(`${normalizedAttachBase}/`)) {
    attachSubPath = cleaned.slice(normalizedAttachBase.length + 1);
  }

  if (attachSubPath !== null) {
    const candidate = path.posix.resolve(normalizedAttachBase, attachSubPath);
    if (
      candidate !== normalizedAttachBase &&
      !candidate.startsWith(`${normalizedAttachBase}/`)
    ) {
      throw new Error(
        `路径越界：只允许读取附件隔离目录内的文件 (${relativePath})`
      );
    }
    return { absPath: candidate, isAttachment: true };
  }

  return {
    absPath: resolveRepoPath(repoDir, relativePath),
    isAttachment: false,
  };
}

/**
 * 截断过长的终端/文件内容输出，保留头尾关键上下文，防止撑爆 LLM 上下文窗口。
 */
export function truncateOutput(
  text: string,
  maxChars = MAX_TOOL_OUTPUT_CHARS
): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0 || text.length <= maxChars) {
    return text;
  }
  const headSize = Math.floor(maxChars * 0.6);
  const tailSize = maxChars - headSize;
  const omitted = text.length - maxChars;
  return `${text.slice(0, headSize)}\n\n... [已省略 ${omitted} 个字符] ...\n\n${text.slice(-tailSize)}`;
}

/**
 * 按 `diff --git ` 文件边界裁剪超大 Unified Diff，避免从补丁中间切断导致 `@pierre/diffs` 解析丢文件或 `git apply` 失败。
 */
export function truncateUnifiedDiffByFile(
  diff: string,
  maxChars = MAX_GIT_DIFF_CHARS
): string {
  if (!diff || diff.length <= maxChars) {
    return diff;
  }

  const sections = diff.split(/(?=^diff --git )/m).filter(Boolean);
  if (sections.length <= 1) {
    return diff.slice(0, maxChars);
  }

  const kept: string[] = [];
  let total = 0;
  for (const section of sections) {
    if (total + section.length > maxChars && kept.length > 0) {
      break;
    }
    if (section.length > maxChars && kept.length === 0) {
      kept.push(section.slice(0, maxChars));
      break;
    }
    kept.push(section);
    total += section.length;
  }

  return kept.join("").trimEnd();
}

/**
 * 对日志或错误信息中的敏感凭证进行脱敏，确保 Token 绝不泄露到 SSE 或 LLM 历史中。
 */
export function redactSecrets(
  text: string,
  secrets: Array<string | undefined | null>
): string {
  let result = text;
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 6) {
      result = result.split(trimmed).join("***REDACTED***");
    }
  }
  return result;
}
