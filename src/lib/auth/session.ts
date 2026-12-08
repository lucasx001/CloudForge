import { cookies } from "next/headers";
import { randomTokenHex } from "@/lib/auth/crypto";
import { resolveValidGitHubUserAccessToken } from "@/lib/auth/user-token";
import {
  deleteSessionById,
  getSessionWithUser,
  insertSession,
} from "@/lib/db";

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

export async function getAuthenticatedUser(): Promise<AuthenticatedContext | null> {
  let sessionId: string | null = null;
  try {
    const cookieStore = await cookies();
    sessionId = cookieStore.get(SESSION_COOKIE_NAME)?.value?.trim() ?? null;
  } catch {
    sessionId = null;
  }
  if (!sessionId) return null;

  const now = Date.now();
  const row = await getSessionWithUser(sessionId);
  if (!row) return null;

  if (row.session_expires_at < now) {
    await deleteSessionRecord(sessionId);
    return null;
  }

  const userAccessToken = await resolveValidGitHubUserAccessToken(row);
  if (!userAccessToken) {
    await deleteSessionRecord(sessionId);
    return null;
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
