import {
  type SandboxSession,
  redactSecrets,
  shellQuote,
} from "@cloudforge/sandbox/types";

export interface ParsedGitHubRepo {
  owner: string;
  repo: string;
  fullName: string;
  cloneUrl: string;
  htmlUrl: string;
}

export type GitHubPullRequestState = "open" | "merged" | "closed";

export interface GitHubPullRequestInfo {
  state: GitHubPullRequestState;
  htmlUrl: string;
  number: number;
  title: string;
  headRef: string;
  baseRef: string;
}

const GITHUB_API_HEADERS_BASE = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "cloudforge-agent",
} as const;

const GITHUB_NAME_REGEX = /^[A-Za-z0-9_.-]+$/;

/**
 * 校验并标准化 GitHub 仓库地址。
 * 支持 `https://github.com/owner/repo`、`https://github.com/owner/repo.git` 或 `owner/repo` 简写。
 */
export function parseGitHubRepoUrl(rawInput: string): ParsedGitHubRepo {
  const trimmed = rawInput.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("请输入 GitHub 仓库地址，例如 https://github.com/owner/repo");
  }

  let owner = "";
  let repo = "";

  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`无效的 GitHub URL：${trimmed}`);
    }
    if (parsed.hostname.toLowerCase() !== "github.com") {
      throw new Error("目前仅支持 github.com 仓库地址");
    }
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts.length < 2) {
      throw new Error("GitHub URL 必须包含 owner/repo，例如 https://github.com/owner/repo");
    }
    owner = parts[0];
    repo = parts[1].replace(/\.git$/i, "");
  } else {
    const parts = trimmed.split("/").filter(Boolean);
    if (parts.length !== 2) {
      throw new Error("请输入完整的 GitHub URL 或 owner/repo 格式");
    }
    owner = parts[0];
    repo = parts[1].replace(/\.git$/i, "");
  }

  if (!GITHUB_NAME_REGEX.test(owner) || !GITHUB_NAME_REGEX.test(repo)) {
    throw new Error(`非法的 GitHub 仓库名：${owner}/${repo}`);
  }

  return {
    owner,
    repo,
    fullName: `${owner}/${repo}`,
    cloneUrl: `https://github.com/${owner}/${repo}.git`,
    htmlUrl: `https://github.com/${owner}/${repo}`,
  };
}

function buildAuthenticatedCloneUrl(
  repo: ParsedGitHubRepo,
  token?: string
): string {
  if (!token) return repo.cloneUrl;
  return `https://x-access-token:${encodeURIComponent(token)}@github.com/${repo.owner}/${repo.repo}.git`;
}

/**
 * 查询指定 Pull Request 的实时状态（open / merged / closed）。
 */
export async function getPullRequestStatus(params: {
  repo: ParsedGitHubRepo;
  prNumber: number;
  token?: string;
}): Promise<GitHubPullRequestInfo> {
  const { repo, prNumber, token } = params;
  const secrets = [token, token ? encodeURIComponent(token) : undefined];

  const headers: Record<string, string> = {
    ...GITHUB_API_HEADERS_BASE,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  const res = await fetch(
    `https://api.github.com/repos/${repo.owner}/${repo.repo}/pulls/${prNumber}`,
    { headers, cache: "no-store" }
  );

  const data = (await res.json().catch(() => ({}))) as {
    state?: string;
    merged?: boolean;
    merged_at?: string | null;
    html_url?: string;
    number?: number;
    title?: string;
    head?: { ref?: string };
    base?: { ref?: string };
    message?: string;
  };

  if (!res.ok) {
    const detail = data.message || `HTTP ${res.status}`;
    throw new Error(
      `查询 PR #${prNumber} 状态失败：${redactSecrets(detail, secrets)}`
    );
  }

  const state: GitHubPullRequestState =
    data.merged || Boolean(data.merged_at)
      ? "merged"
      : data.state === "closed"
        ? "closed"
        : "open";

  return {
    state,
    htmlUrl: data.html_url || `${repo.htmlUrl}/pull/${prNumber}`,
    number: data.number ?? prNumber,
    title: data.title ?? "",
    headRef: data.head?.ref ?? "",
    baseRef: data.base?.ref ?? "",
  };
}

/**
 * 重新打开已关闭（未合并）的 Pull Request。
 */
export async function reopenPullRequest(params: {
  repo: ParsedGitHubRepo;
  prNumber: number;
  token: string;
}): Promise<GitHubPullRequestInfo> {
  const { repo, prNumber, token } = params;
  const secrets = [token, encodeURIComponent(token)];

  const current = await getPullRequestStatus({ repo, prNumber, token });
  if (current.state === "merged") {
    throw new Error(`PR #${prNumber} 已合并，无法重新打开。`);
  }
  if (current.state === "open") {
    return current;
  }

  const res = await fetch(
    `https://api.github.com/repos/${repo.owner}/${repo.repo}/pulls/${prNumber}`,
    {
      method: "PATCH",
      headers: {
        ...GITHUB_API_HEADERS_BASE,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ state: "open" }),
    }
  );

  const data = (await res.json().catch(() => ({}))) as {
    state?: string;
    merged?: boolean;
    merged_at?: string | null;
    html_url?: string;
    number?: number;
    title?: string;
    head?: { ref?: string };
    base?: { ref?: string };
    message?: string;
    errors?: Array<{ message?: string }>;
  };

  if (!res.ok) {
    const detail =
      data.errors?.map((e) => e.message).filter(Boolean).join("; ") ||
      data.message ||
      `HTTP ${res.status}`;
    throw new Error(
      `重新打开 PR #${prNumber} 失败：${redactSecrets(detail, secrets)}`
    );
  }

  return {
    state: "open",
    htmlUrl: data.html_url || current.htmlUrl,
    number: data.number ?? prNumber,
    title: data.title ?? current.title,
    headRef: data.head?.ref ?? current.headRef,
    baseRef: data.base?.ref ?? current.baseRef,
  };
}

/**
 * 在云端沙箱中克隆仓库并切出独立工作分支。
 * 克隆后立即将 remote origin 重置为无凭证 URL，确保 Token 绝不残留在 .git/config 中。
 * 当 `preferWorkBranch` 为 true（例如继续修改已有 PR / Reopen PR 重建沙箱）时，优先直接克隆远端已有 workBranch。
 */
export async function cloneRepoInSandbox(params: {
  session: SandboxSession;
  repo: ParsedGitHubRepo;
  baseBranch?: string;
  workBranch: string;
  preferWorkBranch?: boolean;
  token?: string;
}): Promise<{
  resolvedBaseBranch: string;
  checkedOutExistingWorkBranch: boolean;
}> {
  const { session, repo, baseBranch, workBranch, preferWorkBranch, token } =
    params;
  const authUrl = buildAuthenticatedCloneUrl(repo, token);
  const secrets = [token, token ? encodeURIComponent(token) : undefined];

  if (preferWorkBranch && workBranch.trim()) {
    const cleanWorkBranch = workBranch.trim();
    const cleanBaseBranch = baseBranch?.trim() || "main";
    const workCloneCmd = [
      `rm -rf ${shellQuote(session.repoDir)}`,
      `git clone --depth 50 --branch ${shellQuote(cleanWorkBranch)} --single-branch ${shellQuote(authUrl)} ${shellQuote(session.repoDir)}`,
    ].join(" && ");

    const workCloneRes = await session.exec(workCloneCmd, {
      cwd: "/home/user",
      timeoutMs: 90_000,
    });

    if (workCloneRes.exitCode === 0) {
      await session.exec(
        [
          `git remote set-url origin ${shellQuote(repo.cloneUrl)}`,
          `git config user.name ${shellQuote("CloudForge Agent")}`,
          `git config user.email ${shellQuote("cloudforge-agent@users.noreply.github.com")}`,
          `git config push.default current`,
          `(git config push.autoSetupRemote true 2>/dev/null || true)`,
          `(git update-ref refs/cloudforge/pushed HEAD 2>/dev/null || true)`,
          `(git update-ref refs/cloudforge/base HEAD 2>/dev/null || true)`,
        ].join(" && "),
        { cwd: session.repoDir, timeoutMs: 15_000 }
      );

      // 拉取基准主分支并定位 merge-base，确保分支全量 Diff 与 GitHub PR 对比完全一致（绝不将 Token 写入 .git/config）
      await session.exec(
        [
          `(git fetch --depth 50 ${shellQuote(authUrl)} ${shellQuote(`refs/heads/${cleanBaseBranch}:refs/remotes/origin/${cleanBaseBranch}`)} 2>/dev/null || true)`,
          `MERGE_BASE=$(git merge-base ${shellQuote(`refs/remotes/origin/${cleanBaseBranch}`)} HEAD 2>/dev/null || true)`,
          `if [ -n "$MERGE_BASE" ]; then git update-ref refs/cloudforge/branch-base "$MERGE_BASE";`,
          `elif git rev-parse --verify --quiet ${shellQuote(`refs/remotes/origin/${cleanBaseBranch}`)} >/dev/null; then git update-ref refs/cloudforge/branch-base ${shellQuote(`refs/remotes/origin/${cleanBaseBranch}`)};`,
          `else git update-ref refs/cloudforge/branch-base HEAD 2>/dev/null || true; fi`,
        ].join(" ; "),
        { cwd: session.repoDir, timeoutMs: 30_000 }
      );

      return {
        resolvedBaseBranch: cleanBaseBranch,
        checkedOutExistingWorkBranch: true,
      };
    }
  }

  const branchFlag = baseBranch?.trim()
    ? `--branch ${shellQuote(baseBranch.trim())} --single-branch`
    : "";

  const cloneCmd = [
    `rm -rf ${shellQuote(session.repoDir)}`,
    `git clone --depth 1 ${branchFlag} ${shellQuote(authUrl)} ${shellQuote(session.repoDir)}`,
  ].join(" && ");

  const cloneRes = await session.exec(cloneCmd, {
    cwd: "/home/user",
    timeoutMs: 90_000,
  });

  if (cloneRes.exitCode !== 0) {
    const safeErr = redactSecrets(cloneRes.stderr || cloneRes.stdout, secrets);
    throw new Error(`克隆仓库 ${repo.fullName} 失败：${safeErr}`);
  }

  // 立即擦除 .git/config 中可能残留的 Token 凭证
  await session.exec(
    `git remote set-url origin ${shellQuote(repo.cloneUrl)}`,
    { cwd: session.repoDir, timeoutMs: 10_000 }
  );

  // 获取当前默认基准分支名
  const branchRes = await session.exec("git rev-parse --abbrev-ref HEAD", {
    cwd: session.repoDir,
    timeoutMs: 10_000,
  });
  const resolvedBaseBranch =
    baseBranch?.trim() || branchRes.stdout.trim() || "main";

  // 配置提交身份与默认推送策略、创建独立特性分支，并固定两类基准 ref：
  // - refs/cloudforge/branch-base：主分支分叉点（永不随 push 推进，用于计算整个分支相对主分支的 Diff）
  // - refs/cloudforge/pushed（及历史别名 refs/cloudforge/base）：最近推送点（随 push 推进，用于计算未推送提交数与恢复补丁）
  const setupBranchCmd = [
    `git config user.name ${shellQuote("CloudForge Agent")}`,
    `git config user.email ${shellQuote("cloudforge-agent@users.noreply.github.com")}`,
    `git config push.default current`,
    `(git config push.autoSetupRemote true 2>/dev/null || true)`,
    `git checkout -b ${shellQuote(workBranch)}`,
    `(git update-ref refs/cloudforge/branch-base HEAD 2>/dev/null || true)`,
    `(git update-ref refs/cloudforge/pushed HEAD 2>/dev/null || true)`,
    `(git update-ref refs/cloudforge/base HEAD 2>/dev/null || true)`,
  ].join(" && ");

  const checkoutRes = await session.exec(setupBranchCmd, {
    cwd: session.repoDir,
    timeoutMs: 15_000,
  });

  if (checkoutRes.exitCode !== 0) {
    throw new Error(
      `创建工作分支 ${workBranch} 失败：${checkoutRes.stderr || checkoutRes.stdout}`
    );
  }

  return {
    resolvedBaseBranch,
    checkedOutExistingWorkBranch: false,
  };
}

/**
 * 提交修改、瞬时凭证推送分支并创建或更新 Pull Request。
 * 若传入 `existingPrNumber`（或远端已存在同分支 open PR），直接推送新提交更新该 PR 而不重复创建。
 */
export async function pushBranchAndCreatePr(params: {
  session: SandboxSession;
  repo: ParsedGitHubRepo;
  baseBranch: string;
  workBranch: string;
  commitMessage: string;
  prTitle: string;
  prBody: string;
  existingPrNumber?: number;
  existingPrUrl?: string;
  token?: string;
}): Promise<{ prUrl: string; prNumber: number; updated: boolean }> {
  const {
    session,
    repo,
    baseBranch,
    workBranch,
    commitMessage,
    prTitle,
    prBody,
    existingPrNumber,
    existingPrUrl,
    token,
  } = params;

  if (!token) {
    throw new Error(
      "当前仓库未获得 GitHub App 写权限授权，无法推送分支与创建 PR。请先使用 GitHub 登录并将 CloudForge GitHub App 安装授权到该仓库。"
    );
  }

  const secrets = [token, encodeURIComponent(token)];

  // 若已有 PR，先实时核验其状态，阻止向已合并/已关闭的 PR 盲目推送
  if (existingPrNumber) {
    const prInfo = await getPullRequestStatus({
      repo,
      prNumber: existingPrNumber,
      token,
    });
    if (prInfo.state === "merged") {
      throw new Error(`PR #${existingPrNumber} 已合并，禁止继续推送修改。`);
    }
    if (prInfo.state === "closed") {
      throw new Error(
        `PR #${existingPrNumber} 已关闭，请先 Reopen 该 PR 后再推送修改。`
      );
    }
  }

  const statusRes = await session.exec("git status --porcelain", {
    cwd: session.repoDir,
    timeoutMs: 15_000,
  });
  const hasDirtyFiles = Boolean(statusRes.stdout.trim());

  if (hasDirtyFiles) {
    const commitRes = await session.exec(
      `git add -A && git commit -m ${shellQuote(commitMessage)}`,
      { cwd: session.repoDir, timeoutMs: 30_000 }
    );
    if (commitRes.exitCode !== 0) {
      const combined = `${commitRes.stdout}\n${commitRes.stderr}`.trim();
      if (!combined.toLowerCase().includes("nothing to commit")) {
        throw new Error(`git commit 失败：${redactSecrets(combined, secrets)}`);
      }
    }
  }

  const authPushUrl = buildAuthenticatedCloneUrl(repo, token);
  const pushRes = await session.exec(
    `git push ${shellQuote(authPushUrl)} ${shellQuote(`HEAD:refs/heads/${workBranch}`)}`,
    { cwd: session.repoDir, timeoutMs: 60_000 }
  );

  if (pushRes.exitCode !== 0) {
    const safeErr = redactSecrets(pushRes.stderr || pushRes.stdout, secrets);
    throw new Error(`推送分支 ${workBranch} 到 GitHub 失败：${safeErr}`);
  }

  // 推送成功后仅推进已推送基准 ref（绝不移动 refs/cloudforge/branch-base，保留分支全量 Diff 视图）
  await session.exec(
    "git update-ref refs/cloudforge/pushed HEAD && git update-ref refs/cloudforge/base HEAD",
    {
      cwd: session.repoDir,
      timeoutMs: 10_000,
    }
  );

  if (existingPrNumber) {
    return {
      prUrl: existingPrUrl || `${repo.htmlUrl}/pull/${existingPrNumber}`,
      prNumber: existingPrNumber,
      updated: true,
    };
  }

  const prResponse = await fetch(
    `https://api.github.com/repos/${repo.owner}/${repo.repo}/pulls`,
    {
      method: "POST",
      headers: {
        ...GITHUB_API_HEADERS_BASE,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        title: prTitle,
        body: prBody,
        head: workBranch,
        base: baseBranch,
      }),
    }
  );

  const prData = (await prResponse.json().catch(() => ({}))) as {
    html_url?: string;
    number?: number;
    message?: string;
    errors?: Array<{ message?: string }>;
  };

  if (!prResponse.ok || !prData.html_url || !prData.number) {
    // 若分支上已经存在打开的 PR（422），自动复用该 PR 避免重复报错
    if (prResponse.status === 422) {
      const listRes = await fetch(
        `https://api.github.com/repos/${repo.owner}/${repo.repo}/pulls?head=${encodeURIComponent(`${repo.owner}:${workBranch}`)}&state=open`,
        {
          headers: {
            ...GITHUB_API_HEADERS_BASE,
            Authorization: `Bearer ${token}`,
          },
          cache: "no-store",
        }
      );
      if (listRes.ok) {
        const listData = (await listRes.json().catch(() => [])) as Array<{
          html_url?: string;
          number?: number;
        }>;
        const firstOpen = listData[0];
        if (firstOpen?.html_url && firstOpen?.number) {
          return {
            prUrl: firstOpen.html_url,
            prNumber: firstOpen.number,
            updated: true,
          };
        }
      }
    }

    const detail =
      prData.errors?.map((e) => e.message).filter(Boolean).join("; ") ||
      prData.message ||
      `HTTP ${prResponse.status}`;
    throw new Error(`创建 GitHub PR 失败：${redactSecrets(detail, secrets)}`);
  }

  return {
    prUrl: prData.html_url,
    prNumber: prData.number,
    updated: false,
  };
}

/**
 * 仅在云端沙箱内执行本地 git commit（不推送至远端），便于用户按步提交并在分支全量 Diff 中继续审阅。
 */
export async function commitWorkBranchLocally(params: {
  session: SandboxSession;
  commitMessage: string;
}): Promise<{
  commitSha: string;
  committed: boolean;
}> {
  const { session, commitMessage } = params;
  const statusRes = await session.exec("git status --porcelain", {
    cwd: session.repoDir,
    timeoutMs: 15_000,
  });
  const hasDirtyFiles = Boolean(statusRes.stdout.trim());

  let committed = false;
  if (hasDirtyFiles) {
    const commitRes = await session.exec(
      `git add -A && git commit -m ${shellQuote(commitMessage)}`,
      { cwd: session.repoDir, timeoutMs: 30_000 }
    );
    if (commitRes.exitCode !== 0) {
      const combined = `${commitRes.stdout}\n${commitRes.stderr}`.trim();
      if (!combined.toLowerCase().includes("nothing to commit")) {
        throw new Error(`git commit 失败：${combined}`);
      }
    } else {
      committed = true;
    }
  }

  const shaRes = await session.exec("git rev-parse --short HEAD", {
    cwd: session.repoDir,
    timeoutMs: 10_000,
  });
  const commitSha = shaRes.stdout.trim() || "HEAD";

  return {
    commitSha,
    committed,
  };
}

/**
 * 手动提交当前沙箱工作区变更并推送到远端工作分支（不强制创建 PR，适合用户随时手动 Commit & Push）。
 * 严格使用瞬时 Token URL 推送，绝不修改 `.git/config` 中的 `origin` 远端地址。
 */
export async function commitAndPushWorkBranch(params: {
  session: SandboxSession;
  repo: ParsedGitHubRepo;
  workBranch: string;
  commitMessage: string;
  existingPrNumber?: number;
  token?: string;
}): Promise<{
  commitSha: string;
  committed: boolean;
  pushed: boolean;
}> {
  const {
    session,
    repo,
    workBranch,
    commitMessage,
    existingPrNumber,
    token,
  } = params;

  if (!token) {
    throw new Error(
      "当前仓库未获得 GitHub App 写权限授权，无法执行 Commit & Push。请先通过 GitHub App 授权该仓库。"
    );
  }

  const secrets = [token, encodeURIComponent(token)];

  if (existingPrNumber) {
    const prInfo = await getPullRequestStatus({
      repo,
      prNumber: existingPrNumber,
      token,
    });
    if (prInfo.state === "merged") {
      throw new Error(`PR #${existingPrNumber} 已合并，禁止继续推送修改。`);
    }
    if (prInfo.state === "closed") {
      throw new Error(
        `PR #${existingPrNumber} 已关闭，请先 Reopen 该 PR 后再推送修改。`
      );
    }
  }

  const statusRes = await session.exec("git status --porcelain", {
    cwd: session.repoDir,
    timeoutMs: 15_000,
  });
  const hasDirtyFiles = Boolean(statusRes.stdout.trim());

  let committed = false;
  if (hasDirtyFiles) {
    const commitRes = await session.exec(
      `git add -A && git commit -m ${shellQuote(commitMessage)}`,
      { cwd: session.repoDir, timeoutMs: 30_000 }
    );
    if (commitRes.exitCode !== 0) {
      const combined = `${commitRes.stdout}\n${commitRes.stderr}`.trim();
      if (!combined.toLowerCase().includes("nothing to commit")) {
        throw new Error(`git commit 失败：${redactSecrets(combined, secrets)}`);
      }
    } else {
      committed = true;
    }
  }

  const authPushUrl = buildAuthenticatedCloneUrl(repo, token);
  const pushRes = await session.exec(
    `git push ${shellQuote(authPushUrl)} ${shellQuote(`HEAD:refs/heads/${workBranch}`)}`,
    { cwd: session.repoDir, timeoutMs: 60_000 }
  );

  if (pushRes.exitCode !== 0) {
    const safeErr = redactSecrets(pushRes.stderr || pushRes.stdout, secrets);
    throw new Error(`推送分支 ${workBranch} 到 GitHub 失败：${safeErr}`);
  }

  // 推送成功后仅推进已推送基准 ref（保留 refs/cloudforge/branch-base 以维持分支全量 Diff）
  await session.exec(
    "git update-ref refs/cloudforge/pushed HEAD && git update-ref refs/cloudforge/base HEAD",
    {
      cwd: session.repoDir,
      timeoutMs: 10_000,
    }
  );

  const shaRes = await session.exec("git rev-parse --short HEAD", {
    cwd: session.repoDir,
    timeoutMs: 10_000,
  });
  const commitSha = shaRes.stdout.trim() || "HEAD";
  const pushOutput = `${pushRes.stdout}\n${pushRes.stderr}`.toLowerCase();
  const pushed = !pushOutput.includes("everything up-to-date");

  return {
    commitSha,
    committed,
    pushed,
  };
}
