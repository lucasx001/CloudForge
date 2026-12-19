import { decryptSecret, encryptSecret } from "@/lib/auth/crypto";
import { type UserRow, getUserById, updateUserTokens } from "@cloudforge/db";
import {
  getGitHubAppConfig,
  refreshGitHubUserToken,
} from "@/lib/github-app/client";

/**
 * 解密用户存储的 GitHub OAuth Token；若临近过期且存在 refresh_token，自动无感刷新并回写数据库。
 * 不依赖 `next/headers`，可安全用于 Next.js API Route 与 Trigger.dev Worker。
 */
export async function resolveValidGitHubUserAccessToken(
  row: UserRow
): Promise<string | null> {
  const now = Date.now();
  let userAccessToken: string;
  try {
    userAccessToken = decryptSecret(row.access_token_enc);
  } catch {
    return null;
  }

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

  return userAccessToken;
}

export async function getValidGitHubUserAccessToken(
  userId: string
): Promise<string | null> {
  const user = await getUserById(userId);
  if (!user) return null;
  return resolveValidGitHubUserAccessToken(user);
}
