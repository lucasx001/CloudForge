import { type SandboxSession, redactSecrets } from "@/lib/sandbox/types";

export interface ParsedGitHubRepo {
  owner: string;
  repo: string;
  fullName: string;
  cloneUrl: string;
  htmlUrl: string;
}

const GITHUB_NAME_REGEX = /^[A-Za-z0-9_.-]+$/;

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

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

export function resolveGitHubToken(requestToken?: string): string | undefined {
  const candidate = requestToken?.trim() || process.env.GITHUB_TOKEN?.trim();
  return candidate || undefined;
}

export function buildAuthenticatedCloneUrl(
  repo: ParsedGitHubRepo,
  token?: string
): string {
  if (!token) return repo.cloneUrl;
  return `https://x-access-token:${encodeURIComponent(token)}@github.com/${repo.owner}/${repo.repo}.git`;
}

/**
 * 在云端沙箱中克隆仓库并切出独立工作分支。
 * 克隆后立即将 remote origin 重置为无凭证 URL，确保 Token 绝不残留在 .git/config 中。
 */
export async function cloneRepoInSandbox(params: {
  session: SandboxSession;
  repo: ParsedGitHubRepo;
  baseBranch?: string;
  workBranch: string;
  token?: string;
}): Promise<{ resolvedBaseBranch: string }> {
  const { session, repo, baseBranch, workBranch, token } = params;
  const authUrl = buildAuthenticatedCloneUrl(repo, token);
  const secrets = [token, token ? encodeURIComponent(token) : undefined];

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

  // 配置提交身份并创建独立特性分支
  const setupBranchCmd = [
    `git config user.name ${shellQuote("CloudForge Agent")}`,
    `git config user.email ${shellQuote("cloudforge-agent@users.noreply.github.com")}`,
    `git checkout -b ${shellQuote(workBranch)}`,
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

  return { resolvedBaseBranch };
}

/**
 * 提交修改、瞬时凭证推送分支并调用 GitHub REST API 创建 Pull Request。
 */
export async function pushBranchAndCreatePr(params: {
  session: SandboxSession;
  repo: ParsedGitHubRepo;
  baseBranch: string;
  workBranch: string;
  commitMessage: string;
  prTitle: string;
  prBody: string;
  token?: string;
}): Promise<{ prUrl: string; prNumber: number }> {
  const {
    session,
    repo,
    baseBranch,
    workBranch,
    commitMessage,
    prTitle,
    prBody,
    token,
  } = params;

  if (!token) {
    throw new Error(
      "未配置 GITHUB_TOKEN，无法推送分支与创建 PR。请在 .env.local 配置 GITHUB_TOKEN（或在页面高级设置中临时填入 Fine-grained PAT）。"
    );
  }

  const secrets = [token, encodeURIComponent(token)];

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

  const authPushUrl = buildAuthenticatedCloneUrl(repo, token);
  const pushRes = await session.exec(
    `git push ${shellQuote(authPushUrl)} ${shellQuote(`HEAD:refs/heads/${workBranch}`)}`,
    { cwd: session.repoDir, timeoutMs: 60_000 }
  );

  if (pushRes.exitCode !== 0) {
    const safeErr = redactSecrets(pushRes.stderr || pushRes.stdout, secrets);
    throw new Error(`推送分支 ${workBranch} 到 GitHub 失败：${safeErr}`);
  }

  const prResponse = await fetch(
    `https://api.github.com/repos/${repo.owner}/${repo.repo}/pulls`,
    {
      method: "POST",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
        "User-Agent": "cloudforge-agent",
      },
      body: JSON.stringify({
        title: prTitle,
        body: prBody,
        head: workBranch,
        base: baseBranch,
      }),
    }
  );

  const prData = (await prResponse.json()) as {
    html_url?: string;
    number?: number;
    message?: string;
    errors?: Array<{ message?: string }>;
  };

  if (!prResponse.ok || !prData.html_url || !prData.number) {
    const detail =
      prData.errors?.map((e) => e.message).filter(Boolean).join("; ") ||
      prData.message ||
      `HTTP ${prResponse.status}`;
    throw new Error(`创建 GitHub PR 失败：${redactSecrets(detail, secrets)}`);
  }

  return {
    prUrl: prData.html_url,
    prNumber: prData.number,
  };
}
