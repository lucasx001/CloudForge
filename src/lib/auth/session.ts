import { cookies } from "next/headers";
import {
  decryptSecret,
  encryptSecret,
  randomTokenHex,
} from "@/lib/auth/crypto";
import {
  deleteSessionById,
  getSessionWithUser,
  insertSession,
  updateUserTokens,
} from "@/lib/db";
import {
  getGitHubAppConfig,
  refreshGitHubUserToken,
} from "@/lib/github-app/client";

export const SESSION_COOKIE_NAME = "code_agent_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface AuthenticatedContext {
  sessionId: string;
  user: {
    id: string;
    githubUserId: number;
    login: string;
    name: string | null;
    avatarUrl: string | null;
    email: string | null;
  };
  userAccessToken: string;
}

export async function createSessionRecord(userId: string): Promise<{
  sessionId: string;
  expiresAt: number;
}> {
  const sessionId = randomTokenHex(32);
  const expiresAt = Date.now() + SESSION_TTL_MS;
  await insertSession({ sessionId, userId, expiresAt });
  return { sessionId, expiresAt };
}

export async function deleteSessionRecord(sessionId: string): Promise<void> {
  await deleteSessionById(sessionId);
}

function extractSessionIdFromCookieHeader(
  cookieHeader: string | null
): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === SESSION_COOKIE_NAME) {
      const value = part.slice(idx + 1).trim();
      return value ? decodeURIComponent(value) : null;
    }
  }
  return null;
}

export async function getAuthenticatedUser(
  req?: Request
): Promise<AuthenticatedContext | null> {
  let sessionId: string | null = null;
  if (req) {
    sessionId = extractSessionIdFromCookieHeader(req.headers.get("cookie"));
  } else {
    try {
      const cookieStore = await cookies();
      sessionId = cookieStore.get(SESSION_COOKIE_NAME)?.value?.trim() ?? null;
    } catch {
      sessionId = null;
    }
  }
  if (!sessionId) return null;

  const now = Date.now();
  const row = await getSessionWithUser(sessionId);
  if (!row) return null;

  if (row.session_expires_at < now) {
    await deleteSessionRecord(sessionId);
    return null;
  }

  let userAccessToken: string;
  try {
    userAccessToken = decryptSecret(row.access_token_enc);
  } catch {
    await deleteSessionRecord(sessionId);
    return null;
  }

  // 若 GitHub App 用户 Token 已临近过期（剩余不足 5 分钟）且存在 refresh_token，自动无感刷新
  if (
    row.token_expires_at &&
    row.token_expires_at - now < 5 * 60 * 1000 &&
    row.refresh_token_enc
  ) {
    const config = getGitHubAppConfig();
    if (config) {
      try {
        const refreshToken = decryptSecret(row.refresh_token_enc);
        const refreshed = await refreshGitHubUserToken({
          refreshToken,
          config,
        });
        userAccessToken = refreshed.accessToken;
        await updateUserTokens({
          userId: row.id,
          accessTokenEnc: encryptSecret(refreshed.accessToken),
          refreshTokenEnc: refreshed.refreshToken
            ? encryptSecret(refreshed.refreshToken)
            : row.refresh_token_enc,
          tokenExpiresAt: refreshed.expiresAt,
        });
      } catch {
        // 刷新失败时继续尝试使用旧 token 或交由下游重新登录
      }
    }
  }

  return {
    sessionId,
    user: {
      id: row.id,
      githubUserId: row.github_user_id,
      login: row.login,
      name: row.name,
      avatarUrl: row.avatar_url,
      email: row.email,
    },
    userAccessToken,
  };
}
