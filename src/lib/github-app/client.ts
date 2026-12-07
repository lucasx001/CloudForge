import crypto from "node:crypto";
import {
  listUserInstallations,
  replaceUserInstallations,
} from "@/lib/db";

const GITHUB_API_BASE = "https://api.github.com";

export interface GitHubAppConfig {
  appId: string;
  appSlug: string;
  clientId: string;
  clientSecret: string;
  privateKeyPem: string;
  appUrl: string;
  webhookSecret?: string;
}

export interface GitHubOAuthTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
}

export interface GitHubUserProfile {
  id: number;
  login: string;
  name: string | null;
  avatar_url: string | null;
  email: string | null;
}

export interface AuthorizedRepository {
  id: number;
  fullName: string;
  owner: string;
  name: string;
  private: boolean;
  defaultBranch: string;
  htmlUrl: string;
  installationId: number;
  updatedAt: string;
}

export interface RepositoryBranch {
  name: string;
  protected: boolean;
  sha: string;
}

function normalizePrivateKeyPem(raw: string): string {
  const trimmed = raw.trim().replace(/^["']|["']$/g, "");
  // 支持单行转义 \n 的 PEM，或 Base64 编码的 PEM
  if (trimmed.includes("-----BEGIN")) {
    return trimmed.replace(/\\n/g, "\n");
  }
  const decoded = Buffer.from(trimmed, "base64").toString("utf8");
  if (decoded.includes("-----BEGIN")) {
    return decoded;
  }
  return trimmed;
}

export function getAppUrl(requestOrigin?: string): string {
  return (
    process.env.APP_URL?.trim().replace(/\/+$/, "") ||
    requestOrigin?.replace(/\/+$/, "") ||
    "http://localhost:3000"
  );
}

export function getGitHubAppConfig(requestOrigin?: string): GitHubAppConfig | null {
  const appId = process.env.GITHUB_APP_ID?.trim();
  const appSlug = process.env.GITHUB_APP_SLUG?.trim();
  const clientId = process.env.GITHUB_APP_CLIENT_ID?.trim();
  const clientSecret = process.env.GITHUB_APP_CLIENT_SECRET?.trim();
  const rawKey = process.env.GITHUB_APP_PRIVATE_KEY?.trim();

  if (!appId || !appSlug || !clientId || !clientSecret || !rawKey) {
    return null;
  }

  return {
    appId,
    appSlug,
    clientId,
    clientSecret,
    privateKeyPem: normalizePrivateKeyPem(rawKey),
    appUrl: getAppUrl(requestOrigin),
    webhookSecret: process.env.GITHUB_APP_WEBHOOK_SECRET?.trim() || undefined,
  };
}

export function getGitHubAppMissingVars(): string[] {
  const required = [
    "APP_ENCRYPTION_SECRET",
    "GITHUB_APP_ID",
    "GITHUB_APP_SLUG",
    "GITHUB_APP_CLIENT_ID",
    "GITHUB_APP_CLIENT_SECRET",
    "GITHUB_APP_PRIVATE_KEY",
  ];
  return required.filter((name) => !process.env[name]?.trim());
}

export function getGitHubAppInstallUrl(appSlug?: string | null): string | null {
  const slug = appSlug?.trim() || process.env.GITHUB_APP_SLUG?.trim();
  if (!slug) return null;
  return `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`;
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/**
 * 使用 Node 原生 crypto 签发 GitHub App RS256 JWT（有效期 9 分钟）。
 */
export function signGitHubAppJwt(config?: GitHubAppConfig): string {
  const resolved = config ?? getGitHubAppConfig();
  if (!resolved) {
    throw new Error(
      `GitHub App 尚未完整配置，缺少环境变量：${getGitHubAppMissingVars().join(", ")}`
    );
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iat: nowSec - 60,
      exp: nowSec + 9 * 60,
      iss: resolved.appId,
    })
  );

  const signingInput = `${header}.${payload}`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();

  const signature = signer.sign(resolved.privateKeyPem);
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

export async function exchangeOAuthCodeForTokens(params: {
  code: string;
  redirectUri: string;
  config: GitHubAppConfig;
}): Promise<GitHubOAuthTokens> {
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      client_id: params.config.clientId,
      client_secret: params.config.clientSecret,
      code: params.code,
      redirect_uri: params.redirectUri,
    }),
  });

  const data = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!res.ok || !data.access_token) {
    throw new Error(
      `GitHub OAuth 换取 Token 失败：${data.error_description || data.error || `HTTP ${res.status}`}`
    );
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? null,
    expiresAt:
      typeof data.expires_in === "number"
        ? Date.now() + data.expires_in * 1000
        : null,
  };
}

export async function refreshGitHubUserToken(params: {
  refreshToken: string;
  config: GitHubAppConfig;
}): Promise<GitHubOAuthTokens> {
  const res = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      client_id: params.config.clientId,
      client_secret: params.config.clientSecret,
      grant_type: "refresh_token",
      refresh_token: params.refreshToken,
    }),
  });

  const data = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };

  if (!res.ok || !data.access_token) {
    throw new Error(
      `刷新 GitHub 用户 Token 失败：${data.error_description || data.error || `HTTP ${res.status}`}`
    );
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? params.refreshToken,
    expiresAt:
      typeof data.expires_in === "number"
        ? Date.now() + data.expires_in * 1000
        : null,
  };
}

function githubHeaders(token: string): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "cloudforge-agent",
  };
}

export async function fetchGitHubUserProfile(
  userAccessToken: string
): Promise<GitHubUserProfile> {
  const res = await fetch(`${GITHUB_API_BASE}/user`, {
    headers: githubHeaders(userAccessToken),
  });

  if (!res.ok) {
    throw new Error(`获取 GitHub 用户信息失败 (HTTP ${res.status})`);
  }

  return (await res.json()) as GitHubUserProfile;
}

/**
 * 同步当前登录用户对本 GitHub App 的全部安装记录到 Neon PostgreSQL 数据库。
 */
export async function syncUserGitHubInstallations(
  userId: string,
  userAccessToken: string
) {
  const res = await fetch(`${GITHUB_API_BASE}/user/installations?per_page=100`, {
    headers: githubHeaders(userAccessToken),
  });

  if (!res.ok) {
    throw new Error(`同步 GitHub App 安装列表失败 (HTTP ${res.status})`);
  }

  const data = (await res.json()) as {
    installations?: Array<{
      id: number;
      account?: { login?: string; type?: string; avatar_url?: string };
      repository_selection?: string;
    }>;
  };

  const normalized = (data.installations ?? []).map((inst) => ({
    installationId: inst.id,
    accountLogin: inst.account?.login ?? "unknown",
    accountType: inst.account?.type ?? "User",
    accountAvatarUrl: inst.account?.avatar_url ?? null,
    repositorySelection: inst.repository_selection ?? "selected",
  }));

  await replaceUserInstallations(userId, normalized);
  return listUserInstallations(userId);
}

/**
 * 列出当前登录用户在所有已安装 GitHub App 中授权访问的仓库列表。
 */
export async function listUserAuthorizedRepositories(
  userId: string,
  userAccessToken: string
): Promise<{
  installations: Awaited<ReturnType<typeof listUserInstallations>>;
  repositories: AuthorizedRepository[];
}> {
  const installations = await syncUserGitHubInstallations(
    userId,
    userAccessToken
  );

  const repos: AuthorizedRepository[] = [];
  const seen = new Set<string>();

  for (const inst of installations) {
    const res = await fetch(
      `${GITHUB_API_BASE}/user/installations/${inst.installation_id}/repositories?per_page=100`,
      { headers: githubHeaders(userAccessToken) }
    );
    if (!res.ok) continue;

    const payload = (await res.json()) as {
      repositories?: Array<{
        id: number;
        full_name: string;
        name: string;
        owner?: { login?: string };
        private: boolean;
        default_branch?: string;
        html_url: string;
        updated_at?: string;
      }>;
    };

    for (const r of payload.repositories ?? []) {
      if (seen.has(r.full_name)) continue;
      seen.add(r.full_name);
      repos.push({
        id: r.id,
        fullName: r.full_name,
        owner: r.owner?.login ?? r.full_name.split("/")[0] ?? "",
        name: r.name,
        private: Boolean(r.private),
        defaultBranch: r.default_branch ?? "main",
        htmlUrl: r.html_url,
        installationId: inst.installation_id,
        updatedAt: r.updated_at ?? "",
      });
    }
  }

  repos.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { installations, repositories: repos };
}

/**
 * 使用 GitHub App JWT 签发单仓库作用域、1 小时过期的短生命周期 Installation Access Token (`ghs_...`)。
 */
export async function mintInstallationAccessToken(params: {
  installationId: number;
  repoName?: string;
  config?: GitHubAppConfig;
}): Promise<{ token: string; expiresAt: string }> {
  const jwt = signGitHubAppJwt(params.config);

  const body: Record<string, unknown> = {
    permissions: {
      contents: "write",
      pull_requests: "write",
    },
  };
  if (params.repoName) {
    body.repositories = [params.repoName];
  }

  const res = await fetch(
    `${GITHUB_API_BASE}/app/installations/${params.installationId}/access_tokens`,
    {
      method: "POST",
      headers: {
        ...githubHeaders(jwt),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }
  );

  const data = (await res.json()) as {
    token?: string;
    expires_at?: string;
    message?: string;
  };

  if (!res.ok || !data.token) {
    throw new Error(
      `签发 GitHub App Installation Token 失败：${data.message || `HTTP ${res.status}`}`
    );
  }

  return {
    token: data.token,
    expiresAt: data.expires_at ?? "",
  };
}

/**
 * 校验当前登录用户有权访问目标仓库所属的 GitHub App Installation，并签发最小权限短生命周期 Token。
 * 若用户未安装对应仓库的 GitHub App，返回 null（可平滑回退到公开库只读模式）。
 */
export async function mintRepoScopedTokenForUser(params: {
  userId: string;
  userAccessToken: string;
  owner: string;
  repo: string;
}): Promise<{ token: string; installationId: number } | null> {
  const config = getGitHubAppConfig();
  if (!config) return null;

  // 先确保用户安装列表已存在，若 DB 为空则自动向 GitHub 同步一次
  let userInstallations = await listUserInstallations(params.userId);
  if (userInstallations.length === 0) {
    try {
      userInstallations = await syncUserGitHubInstallations(
        params.userId,
        params.userAccessToken
      );
    } catch {
      return null;
    }
  }

  if (userInstallations.length === 0) return null;
  const allowedInstallationIds = new Set(
    userInstallations.map((i) => i.installation_id)
  );

  // 通过 App JWT 查询该仓库对应的 installation_id
  const jwt = signGitHubAppJwt(config);
  const instRes = await fetch(
    `${GITHUB_API_BASE}/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}/installation`,
    { headers: githubHeaders(jwt) }
  );

  if (!instRes.ok) {
    return null;
  }

  const instData = (await instRes.json()) as { id?: number };
  const installationId = instData.id;

  // 关键越权防护：必须确认该 installation_id 属于当前登录用户授权范围！
  if (!installationId || !allowedInstallationIds.has(installationId)) {
    return null;
  }

  const minted = await mintInstallationAccessToken({
    installationId,
    repoName: params.repo,
    config,
  });

  return {
    token: minted.token,
    installationId,
  };
}

/**
 * 列出指定授权仓库的远端分支列表（使用单仓库作用域 Installation Token）。
 */
export async function listRepositoryBranches(params: {
  owner: string;
  repo: string;
  token: string;
}): Promise<RepositoryBranch[]> {
  const res = await fetch(
    `${GITHUB_API_BASE}/repos/${encodeURIComponent(params.owner)}/${encodeURIComponent(params.repo)}/branches?per_page=100`,
    { headers: githubHeaders(params.token) }
  );

  if (!res.ok) {
    throw new Error(`获取仓库分支列表失败 (HTTP ${res.status})`);
  }

  const data = (await res.json()) as Array<{
    name?: string;
    protected?: boolean;
    commit?: { sha?: string };
  }>;

  return data
    .filter((b): b is { name: string; protected?: boolean; commit?: { sha?: string } } => Boolean(b.name))
    .map((b) => ({
      name: b.name,
      protected: Boolean(b.protected),
      sha: b.commit?.sha ?? "",
    }));
}

/**
 * 使用 HMAC-SHA256 常量时间比对校验 GitHub Webhook 签名。
 */
export function verifyGitHubWebhookSignature(
  rawBody: string,
  signatureHeader: string | null,
  secret: string
): boolean {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }
  const expected =
    "sha256=" +
    crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");

  const a = Buffer.from(signatureHeader, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}
