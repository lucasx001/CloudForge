"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import {
  SESSION_COOKIE_NAME,
  deleteSessionRecord,
  getAuthenticatedUser,
} from "@/lib/auth/session";
import {
  type AuthorizedRepository,
  listUserAuthorizedRepositories,
} from "@/lib/github-app/client";
import { getWorkbenchBootstrapData } from "@/lib/server/workbench-data";
import type { AuthMeResponse, SessionItem } from "@/lib/shared/session-types";

export interface AuthBootstrapActionResult {
  authState: AuthMeResponse;
  sessions: SessionItem[];
  repositories: AuthorizedRepository[];
}

/**
 * 获取当前认证态、最近会话列表与 GitHub 授权仓库列表：
 * 单次 Server Action 内部并发拉取，消除前端多次 API 往返瀑布。
 */
export async function getAuthBootstrapAction(): Promise<AuthBootstrapActionResult> {
  const [{ authState, sessions }, auth] = await Promise.all([
    getWorkbenchBootstrapData(),
    getAuthenticatedUser(),
  ]);

  if (!auth) {
    return {
      authState,
      sessions: [],
      repositories: [],
    };
  }

  let repositories: AuthorizedRepository[] = [];
  try {
    const synced = await listUserAuthorizedRepositories(
      auth.user.id,
      auth.userAccessToken
    );
    repositories = synced.repositories;
  } catch {
    // 外部 GitHub API 瞬时异常时仍返回本地认证与会话列表
  }

  return {
    authState,
    sessions,
    repositories,
  };
}

/**
 * 退出登录：清理数据库 session 记录与 HttpOnly Cookie。
 */
export async function logoutAction(): Promise<{ ok: true }> {
  const cookieStore = await cookies();
  const sessionId = cookieStore.get(SESSION_COOKIE_NAME)?.value?.trim();

  if (sessionId) {
    await deleteSessionRecord(sessionId);
  }

  cookieStore.set(SESSION_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });

  revalidatePath("/");
  return { ok: true };
}
