import { createHash } from "node:crypto";
import {
  cloneRepoInSandbox,
  type ParsedGitHubRepo,
} from "@/lib/code-agent/github";
import {
  deleteRepoEnvSnapshot,
  getRepoEnvSnapshot,
  listRepoEnvSnapshotsByOwner,
  touchRepoEnvSnapshotUsage,
  upsertRepoEnvSnapshot,
} from "@cloudforge/db";
import {
  createSandboxSession,
  deleteSandboxSnapshot,
  evictSandboxSession,
} from "@cloudforge/sandbox/registry";
import {
  type SandboxSession,
  redactSecrets,
  shellQuote,
} from "@cloudforge/sandbox/types";

const SNAPSHOT_SETUP_TIMEOUT_MS = 180_000;

/**
 * 会话取消标记：客户端断开（AbortSignal）时抛出，调用方据此静默收尾而不上报错误。
 * 该标记不含任何凭证，`redactSecrets` 不会抹掉它。
 */
export const SESSION_CANCELLED_MARKER = "__CLOUDFORGE_SESSION_CANCELLED__";

/**
 * 在关键 await 之前检查取消信号：已取消则抛出带标记的 AbortError，
 * 由外层 `safeKillSession + redactSecrets` 路径销毁沙箱，避免空转计费。
 */
function throwIfCancelled(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const err = new Error(SESSION_CANCELLED_MARKER);
  err.name = "AbortError";
  throw err;
}

/**
 * 判定错误是否源自会话取消（用于「不得吞掉取消」的内层 catch）。
 */
export function isSessionCancelledError(err: unknown): boolean {
  return err instanceof Error && err.message.includes(SESSION_CANCELLED_MARKER);
}

const INSPECT_CANDIDATE_FILES = [
  ".cloudforge.json",
  "bun.lock",
  "bun.lockb",
  "pnpm-lock.yaml",
  "yarn.lock",
  "package-lock.json",
  "package.json",
  "go.mod",
  "go.sum",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "uv.lock",
  "pyproject.toml",
  "requirements.txt",
] as const;

interface StackRule {
  stack: string;
  setupCommand: string;
  /** 只要命中其中任意一个文件即匹配该栈；lockfileHash 将对其中存在的所有文件计算 */
  triggerFiles: readonly string[];
  /** 额外纳入 lockfileHash 计算的关联文件（如 go.sum） */
  extraHashFiles?: readonly string[];
}

const STACK_RULES: readonly StackRule[] = [
  {
    stack: "bun",
    setupCommand: "bun install --frozen-lockfile || bun install",
    triggerFiles: ["bun.lock", "bun.lockb"],
  },
  {
    stack: "pnpm",
    setupCommand: "pnpm install --frozen-lockfile || pnpm install",
    triggerFiles: ["pnpm-lock.yaml"],
  },
  {
    stack: "yarn",
    setupCommand: "yarn install --frozen-lockfile || yarn install",
    triggerFiles: ["yarn.lock"],
  },
  {
    stack: "npm",
    setupCommand: "npm ci || npm install",
    triggerFiles: ["package-lock.json"],
  },
  {
    stack: "npm",
    setupCommand: "npm install",
    triggerFiles: ["package.json"],
  },
  {
    stack: "go",
    setupCommand: "go mod download",
    triggerFiles: ["go.mod"],
    extraHashFiles: ["go.sum"],
  },
  {
    stack: "maven",
    setupCommand: "mvn -B -q dependency:go-offline",
    triggerFiles: ["pom.xml"],
  },
  {
    stack: "gradle",
    setupCommand: "(./gradlew dependencies --quiet || gradle dependencies --quiet)",
    triggerFiles: ["build.gradle", "build.gradle.kts"],
  },
  {
    stack: "uv",
    setupCommand: "uv sync --frozen || uv sync",
    triggerFiles: ["uv.lock"],
  },
  {
    stack: "python",
    setupCommand: "uv sync || pip install -e .",
    triggerFiles: ["pyproject.toml"],
  },
  {
    stack: "pip",
    setupCommand:
      "uv pip install --system -r requirements.txt || pip install -r requirements.txt",
    triggerFiles: ["requirements.txt"],
  },
];

export interface RepoEnvironmentInfo {
  lockfileHash: string;
  setupCommand: string | null;
  detectedStack: string | null;
}

export interface ProvisionRepoSandboxParams {
  threadId: string;
  repo: ParsedGitHubRepo;
  baseBranch?: string;
  workBranch: string;
  preferWorkBranch?: boolean;
  token?: string;
  onStatus?: (phase: "creating_sandbox" | "cloning", message: string) => void;
  /** 沙箱刚分配完成时的回调（可用于实时记录 sandboxId 或检查取消信号） */
  onSandboxCreated?: (sandboxId: string) => Promise<void> | void;
  /** Whether to run initial dependency setup & capture a new snapshot on cold miss */
  warmupSnapshot?: boolean;
  /** 会话取消信号：客户端断开后立即中止后续克隆 / 安装 / 建快照，避免沙箱空转到 E2B 超时 */
  signal?: AbortSignal;
}

export interface ProvisionRepoSandboxResult {
  session: SandboxSession;
  resolvedBaseBranch: string;
  checkedOutExistingWorkBranch: boolean;
  usedSnapshot: boolean;
}

function buildAuthenticatedCloneUrl(
  repo: ParsedGitHubRepo,
  token?: string
): string {
  if (!token) return repo.cloneUrl;
  return `https://x-access-token:${encodeURIComponent(token)}@github.com/${repo.owner}/${repo.repo}.git`;
}

function isLikelyGitAuthError(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("authentication failed") ||
    lower.includes("could not read username") ||
    lower.includes("invalid username or password") ||
    lower.includes("the requested url returned error: 401") ||
    lower.includes("the requested url returned error: 403") ||
    lower.includes("permission denied")
  );
}

/**
 * 仓库级预热快照开关：默认开启，可通过 `E2B_REPO_SNAPSHOTS=false|0` 关闭。
 */
export function isRepoEnvSnapshotsEnabled(): boolean {
  const raw = process.env.E2B_REPO_SNAPSHOTS?.trim().toLowerCase();
  return raw !== "false" && raw !== "0";
}

/**
 * 生成确定性的 E2B 快照名称（相同仓库 + 基准分支覆盖复用，避免快照堆积）。
 */
export function buildRepoSnapshotName(
  repoFullName: string,
  baseBranch: string
): string {
  const key = `${repoFullName.trim().toLowerCase()}:${baseBranch.trim()}`;
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return `cf-env-${digest}`;
}

/**
 * 探测仓库技术栈、依赖安装命令及 lockfile 内容 sha256 哈希。
 */
export async function inspectRepoEnvironment(
  session: SandboxSession
): Promise<RepoEnvironmentInfo> {
  const fileList = INSPECT_CANDIDATE_FILES.map((f) => shellQuote(f)).join(" ");
  const hashCmd = [
    `for f in ${fileList}; do`,
    `if [ -f "$f" ]; then (sha256sum "$f" 2>/dev/null || shasum -a 256 "$f" 2>/dev/null || true); fi;`,
    `done`,
  ].join(" ");

  const hashRes = await session.exec(hashCmd, {
    cwd: session.repoDir,
    timeoutMs: 15_000,
  });

  const fileHashes = new Map<string, string>();
  for (const rawLine of hashRes.stdout.split(/\r?\n/)) {
    const match = rawLine.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
    if (!match) continue;
    const [, digest, filename] = match;
    fileHashes.set(filename.trim(), digest.toLowerCase());
  }

  let customSetupCommand: string | null = null;
  if (fileHashes.has(".cloudforge.json")) {
    try {
      const rawConfig = await session.readFile(".cloudforge.json");
      const parsed = JSON.parse(rawConfig) as { setupCommand?: unknown };
      if (
        typeof parsed?.setupCommand === "string" &&
        parsed.setupCommand.trim()
      ) {
        customSetupCommand = parsed.setupCommand.trim();
      }
    } catch {
      // 忽略格式不合法的 .cloudforge.json，回退自动探测
    }
  }

  let matchedRule: StackRule | null = null;
  for (const rule of STACK_RULES) {
    if (rule.triggerFiles.some((file) => fileHashes.has(file))) {
      matchedRule = rule;
      break;
    }
  }

  const setupCommand = customSetupCommand ?? matchedRule?.setupCommand ?? null;
  const detectedStack =
    matchedRule?.stack ?? (customSetupCommand ? "custom" : null);

  const hashTargets: string[] = [];
  if (customSetupCommand && fileHashes.has(".cloudforge.json")) {
    hashTargets.push(".cloudforge.json");
  }
  if (matchedRule) {
    for (const f of matchedRule.triggerFiles) {
      if (fileHashes.has(f)) hashTargets.push(f);
    }
    for (const f of matchedRule.extraHashFiles ?? []) {
      if (fileHashes.has(f)) hashTargets.push(f);
    }
  }

  if (hashTargets.length === 0) {
    return {
      lockfileHash: "",
      setupCommand,
      detectedStack,
    };
  }

  const combinedInput = hashTargets
    .map((f) => `${f}:${fileHashes.get(f)}`)
    .join("\n");
  const lockfileHash = createHash("sha256")
    .update(combinedInput)
    .digest("hex");

  return {
    lockfileHash,
    setupCommand,
    detectedStack,
  };
}

/**
 * 在写入/更新快照前确保工作区干净且不含任何凭证或会话附件。
 */
async function prepareSandboxForSnapshot(
  session: SandboxSession,
  cleanCloneUrl: string
): Promise<void> {
  await session.exec(
    [
      `git checkout -- . 2>/dev/null || true`,
      `git remote set-url origin ${shellQuote(cleanCloneUrl)}`,
      `rm -f .git/FETCH_HEAD`,
      `rm -rf ${shellQuote(session.attachmentsDir)}/* 2>/dev/null || true`,
    ].join(" && "),
    { cwd: session.repoDir, timeoutMs: 15_000 }
  );
}

async function safeKillSession(
  threadId: string,
  session: SandboxSession | null
): Promise<void> {
  if (!session) return;
  evictSandboxSession(threadId);
  await session.kill().catch(() => {});
}

/**
 * 统一仓库沙箱初始化入口（支持快照秒级命中、增量依赖同步、冷启动预热建快照）：
 * - Step A：命中 `repo_env_snapshots` 时从模板快照秒级拉起，瞬时凭证拉取最新分支并校验 lockfile 哈希；
 * - Step B：未命中或快照失效时执行常规克隆，按需运行依赖预热并捕获文件系统快照供后续会话秒级复用。
 */
export async function provisionRepoSandbox(
  params: ProvisionRepoSandboxParams
): Promise<ProvisionRepoSandboxResult> {
  const {
    threadId,
    repo,
    baseBranch,
    workBranch,
    preferWorkBranch,
    token,
    onStatus,
    onSandboxCreated,
    warmupSnapshot = false,
    signal,
  } = params;

  throwIfCancelled(signal);

  const secrets = [token, token ? encodeURIComponent(token) : undefined];
  const authUrl = buildAuthenticatedCloneUrl(repo, token);
  const cleanWorkBranch = workBranch.trim();
  const normalizedBase = baseBranch?.trim() ?? "";
  const snapshotsEnabled = isRepoEnvSnapshotsEnabled();

  // ============================================================
  // Step A: 尝试命中仓库级预热环境快照
  // ============================================================
  if (snapshotsEnabled && normalizedBase) {
    throwIfCancelled(signal);
    const existing = await getRepoEnvSnapshot(repo.fullName, normalizedBase);
    if (existing?.snapshot_id) {
      let snapshotSession: SandboxSession | null = null;
      let shouldFallbackToCold = false;

      onStatus?.("creating_sandbox", "正在从仓库预热快照极速启动云端沙箱...");

      try {
        throwIfCancelled(signal);
        snapshotSession = await createSandboxSession(threadId, {
          template: existing.snapshot_id,
        });
      } catch (err) {
        if (isSessionCancelledError(err)) throw err;
        console.warn(
          `[env-snapshot] Failed to boot snapshot ${existing.snapshot_id} for ${repo.fullName}:${normalizedBase}:`,
          redactSecrets(
            err instanceof Error ? err.message : String(err ?? ""),
            secrets
          )
        );
        await deleteRepoEnvSnapshot(repo.fullName, normalizedBase).catch(
          () => {}
        );
        snapshotSession = null;
        shouldFallbackToCold = true;
      }

      if (snapshotSession) {
        try {
          // 确认回调（如取消检测 / 记录 sandboxId）必须在 fallback 捕获外执行，取消信号不走冷启动重试
          throwIfCancelled(signal);
          await onSandboxCreated?.(snapshotSession.id);

          throwIfCancelled(signal);
          const gitCheck = await snapshotSession.exec(
            `test -d ${shellQuote(`${snapshotSession.repoDir}/.git`)}`,
            { cwd: "/home/user", timeoutMs: 8_000 }
          );

          if (gitCheck.exitCode !== 0) {
            await deleteRepoEnvSnapshot(repo.fullName, normalizedBase).catch(
              () => {}
            );
            await safeKillSession(threadId, snapshotSession);
            snapshotSession = null;
            shouldFallbackToCold = true;
          } else {
            onStatus?.(
              "cloning",
              `正在同步仓库 ${repo.fullName} 最新代码与分支 ${cleanWorkBranch}...`
            );

            // 确保 origin 始终干净且提交配置完整（绝不将 Token 写入 .git/config）
            throwIfCancelled(signal);
            await snapshotSession.exec(
              [
                `git remote set-url origin ${shellQuote(repo.cloneUrl)}`,
                `git config user.name ${shellQuote("CloudForge Agent")}`,
                `git config user.email ${shellQuote("cloudforge-agent@users.noreply.github.com")}`,
                `git config push.default current`,
                `(git config push.autoSetupRemote true 2>/dev/null || true)`,
              ].join(" && "),
              { cwd: snapshotSession.repoDir, timeoutMs: 15_000 }
            );

            let checkedOutExistingWorkBranch = false;

            if (preferWorkBranch && cleanWorkBranch) {
              throwIfCancelled(signal);
              const fetchWorkRes = await snapshotSession.exec(
                `git fetch --depth 50 ${shellQuote(authUrl)} ${shellQuote(`refs/heads/${cleanWorkBranch}:refs/remotes/origin/${cleanWorkBranch}`)}`,
                { cwd: snapshotSession.repoDir, timeoutMs: 60_000 }
              );

              if (fetchWorkRes.exitCode === 0) {
                throwIfCancelled(signal);
                const checkoutWorkRes = await snapshotSession.exec(
                  [
                    `git checkout -f -B ${shellQuote(cleanWorkBranch)} FETCH_HEAD`,
                    `git clean -fd -e node_modules -e .venv -e target`,
                    `git remote set-url origin ${shellQuote(repo.cloneUrl)}`,
                    `rm -f .git/FETCH_HEAD`,
                    `(git update-ref refs/cloudforge/pushed HEAD 2>/dev/null || true)`,
                    `(git update-ref refs/cloudforge/base HEAD 2>/dev/null || true)`,
                  ].join(" && "),
                  { cwd: snapshotSession.repoDir, timeoutMs: 20_000 }
                );

                if (checkoutWorkRes.exitCode === 0) {
                  throwIfCancelled(signal);
                  await snapshotSession.exec(
                    [
                      `(git fetch --depth 50 ${shellQuote(authUrl)} ${shellQuote(`refs/heads/${normalizedBase}:refs/remotes/origin/${normalizedBase}`)} 2>/dev/null || true)`,
                      `rm -f .git/FETCH_HEAD`,
                      `MERGE_BASE=$(git merge-base ${shellQuote(`refs/remotes/origin/${normalizedBase}`)} HEAD 2>/dev/null || true)`,
                      `if [ -n "$MERGE_BASE" ]; then git update-ref refs/cloudforge/branch-base "$MERGE_BASE";`,
                      `elif git rev-parse --verify --quiet ${shellQuote(`refs/remotes/origin/${normalizedBase}`)} >/dev/null; then git update-ref refs/cloudforge/branch-base ${shellQuote(`refs/remotes/origin/${normalizedBase}`)};`,
                      `else git update-ref refs/cloudforge/branch-base HEAD 2>/dev/null || true; fi`,
                    ].join(" ; "),
                    { cwd: snapshotSession.repoDir, timeoutMs: 30_000 }
                  );
                  checkedOutExistingWorkBranch = true;
                }
              }
            }

            if (!checkedOutExistingWorkBranch) {
              throwIfCancelled(signal);
              const fetchBaseRes = await snapshotSession.exec(
                `git fetch --depth 1 ${shellQuote(authUrl)} ${shellQuote(`refs/heads/${normalizedBase}:refs/remotes/origin/${normalizedBase}`)}`,
                { cwd: snapshotSession.repoDir, timeoutMs: 60_000 }
              );

              if (fetchBaseRes.exitCode !== 0) {
                const safeErr = redactSecrets(
                  fetchBaseRes.stderr || fetchBaseRes.stdout,
                  secrets
                );
                if (isLikelyGitAuthError(safeErr)) {
                  throw new Error(`同步仓库 ${repo.fullName} 失败：${safeErr}`);
                }
                console.warn(
                  `[env-snapshot] Fast fetch failed in snapshot for ${repo.fullName}:${normalizedBase}, falling back to cold clone:`,
                  safeErr
                );
                await deleteRepoEnvSnapshot(
                  repo.fullName,
                  normalizedBase
                ).catch(() => {});
                await safeKillSession(threadId, snapshotSession);
                snapshotSession = null;
                shouldFallbackToCold = true;
              } else {
                throwIfCancelled(signal);
                const resetBaseRes = await snapshotSession.exec(
                  [
                    `git checkout -f -B ${shellQuote(cleanWorkBranch)} FETCH_HEAD`,
                    `git clean -fd -e node_modules -e .venv -e target`,
                    `git remote set-url origin ${shellQuote(repo.cloneUrl)}`,
                    `rm -f .git/FETCH_HEAD`,
                    `(git update-ref refs/cloudforge/branch-base HEAD 2>/dev/null || true)`,
                    `(git update-ref refs/cloudforge/pushed HEAD 2>/dev/null || true)`,
                    `(git update-ref refs/cloudforge/base HEAD 2>/dev/null || true)`,
                  ].join(" && "),
                  { cwd: snapshotSession.repoDir, timeoutMs: 20_000 }
                );

                if (resetBaseRes.exitCode !== 0) {
                  await deleteRepoEnvSnapshot(
                    repo.fullName,
                    normalizedBase
                  ).catch(() => {});
                  await safeKillSession(threadId, snapshotSession);
                  snapshotSession = null;
                  shouldFallbackToCold = true;
                }
              }
            }

            if (!shouldFallbackToCold && snapshotSession) {
              // 复检 lockfile 哈希：未变化则 0s 复用；变化则增量安装并静默刷新快照
              try {
                throwIfCancelled(signal);
                const envInfo = await inspectRepoEnvironment(snapshotSession);
                if (
                  envInfo.lockfileHash &&
                  envInfo.lockfileHash === existing.lockfile_hash
                ) {
                  void touchRepoEnvSnapshotUsage(
                    repo.fullName,
                    normalizedBase
                  ).catch(() => {});
                } else if (
                  envInfo.lockfileHash &&
                  envInfo.lockfileHash !== existing.lockfile_hash &&
                  envInfo.setupCommand
                ) {
                  onStatus?.(
                    "cloning",
                    "检测到依赖锁文件变更，正在增量同步依赖并更新快照..."
                  );
                  const syncRes = await snapshotSession
                    .exec(envInfo.setupCommand, {
                      cwd: snapshotSession.repoDir,
                      timeoutMs: SNAPSHOT_SETUP_TIMEOUT_MS,
                    })
                    .catch(() => null);

                  if (
                    syncRes &&
                    syncRes.exitCode === 0 &&
                    !checkedOutExistingWorkBranch
                  ) {
                    try {
                      await prepareSandboxForSnapshot(
                        snapshotSession,
                        repo.cloneUrl
                      );
                      const updatedSnap = await snapshotSession.createSnapshot({
                        name: existing.snapshot_name,
                        mode: "filesystem",
                      });
                      await upsertRepoEnvSnapshot({
                        repoFullName: repo.fullName,
                        baseBranch: normalizedBase,
                        snapshotId: updatedSnap.snapshotId,
                        snapshotName: existing.snapshot_name,
                        lockfileHash: envInfo.lockfileHash,
                        setupCommand: envInfo.setupCommand,
                        status: "ready",
                      });
                    } catch (snapErr) {
                      if (isSessionCancelledError(snapErr)) throw snapErr;
                      console.warn(
                        `[env-snapshot] Failed to refresh snapshot for ${repo.fullName}:${normalizedBase}:`,
                        redactSecrets(
                          snapErr instanceof Error
                            ? snapErr.message
                            : String(snapErr ?? ""),
                          secrets
                        )
                      );
                    }
                  } else {
                    void touchRepoEnvSnapshotUsage(
                      repo.fullName,
                      normalizedBase
                    ).catch(() => {});
                  }
                } else {
                  void touchRepoEnvSnapshotUsage(
                    repo.fullName,
                    normalizedBase
                  ).catch(() => {});
                }
              } catch (err) {
                if (isSessionCancelledError(err)) throw err;
                void touchRepoEnvSnapshotUsage(
                  repo.fullName,
                  normalizedBase
                ).catch(() => {});
              }

              throwIfCancelled(signal);
              return {
                session: snapshotSession,
                resolvedBaseBranch: normalizedBase,
                checkedOutExistingWorkBranch,
                usedSnapshot: true,
              };
            }
          }
        } catch (err) {
          await safeKillSession(threadId, snapshotSession);
          const safeMsg = redactSecrets(
            err instanceof Error ? err.message : "快照沙箱初始化失败",
            secrets
          );
          throw new Error(safeMsg);
        }
      }
    }
  }

  // ============================================================
  // Step B: 冷启动路径（无可用快照或快照失效）
  // ============================================================
  throwIfCancelled(signal);
  onStatus?.(
    "creating_sandbox",
    `正在为 ${repo.fullName} 分配 E2B Firecracker 云端沙箱...`
  );

  let coldSession: SandboxSession | null = null;
  try {
    throwIfCancelled(signal);
    coldSession = await createSandboxSession(threadId);
    throwIfCancelled(signal);
    await onSandboxCreated?.(coldSession.id);

    onStatus?.(
      "cloning",
      `正在克隆仓库 ${repo.fullName} 并切出工作分支 ${cleanWorkBranch}...`
    );

    throwIfCancelled(signal);
    const { resolvedBaseBranch, checkedOutExistingWorkBranch } =
      await cloneRepoInSandbox({
        session: coldSession,
        repo,
        baseBranch: normalizedBase || undefined,
        workBranch: cleanWorkBranch,
        preferWorkBranch,
        token,
      });

    if (
      warmupSnapshot &&
      snapshotsEnabled &&
      !checkedOutExistingWorkBranch
    ) {
      try {
        const envInfo = await inspectRepoEnvironment(coldSession);
        if (envInfo.setupCommand) {
          onStatus?.(
            "cloning",
            `首次预热 ${repo.fullName} 项目依赖（${envInfo.detectedStack ?? "env"}），后续新建会话将秒级复用...`
          );

          const setupRes = await coldSession
            .exec(envInfo.setupCommand, {
              cwd: coldSession.repoDir,
              timeoutMs: SNAPSHOT_SETUP_TIMEOUT_MS,
            })
            .catch(() => null);

          if (setupRes && setupRes.exitCode === 0) {
            try {
              await prepareSandboxForSnapshot(coldSession, repo.cloneUrl);
              const snapshotName = buildRepoSnapshotName(
                repo.fullName,
                resolvedBaseBranch
              );
              const snapResult = await coldSession.createSnapshot({
                name: snapshotName,
                mode: "filesystem",
              });
              await upsertRepoEnvSnapshot({
                repoFullName: repo.fullName,
                baseBranch: resolvedBaseBranch,
                snapshotId: snapResult.snapshotId,
                snapshotName,
                lockfileHash: envInfo.lockfileHash,
                setupCommand: envInfo.setupCommand,
                status: "ready",
              });
            } catch (snapErr) {
              if (isSessionCancelledError(snapErr)) throw snapErr;
              console.warn(
                `[env-snapshot] Non-fatal snapshot capture error for ${repo.fullName}:${resolvedBaseBranch}:`,
                redactSecrets(
                  snapErr instanceof Error
                    ? snapErr.message
                    : String(snapErr ?? ""),
                  secrets
                )
              );
            }
          }
        }
      } catch (warmupErr) {
        if (isSessionCancelledError(warmupErr)) throw warmupErr;
        console.warn(
          `[env-snapshot] Non-fatal warmup error for ${repo.fullName}:${resolvedBaseBranch}:`,
          redactSecrets(
            warmupErr instanceof Error
              ? warmupErr.message
              : String(warmupErr ?? ""),
            secrets
          )
        );
      }
    }

    throwIfCancelled(signal);
    return {
      session: coldSession,
      resolvedBaseBranch,
      checkedOutExistingWorkBranch,
      usedSnapshot: false,
    };
  } catch (err) {
    await safeKillSession(threadId, coldSession);
    const safeMsg = redactSecrets(
      err instanceof Error ? err.message : "初始化云端沙箱失败",
      secrets
    );
    throw new Error(safeMsg);
  }
}

/**
 * 清理指定 GitHub Account / Owner 名下所有仓库环境快照（用于 GitHub App 卸载/挂起清理）。
 */
export async function cleanupRepoSnapshotsForOwner(
  ownerLogin: string
): Promise<number> {
  const rows = await listRepoEnvSnapshotsByOwner(ownerLogin);
  let deleted = 0;

  for (const row of rows) {
    try {
      await deleteSandboxSnapshot(row.snapshot_id).catch(() => false);
      await deleteRepoEnvSnapshot(row.repo_full_name, row.base_branch);
      deleted += 1;
    } catch {
      // best-effort cleanup
    }
  }

  return deleted;
}
