import { revalidateTag } from "next/cache";
import { NextResponse } from "next/server";
import { encryptSecret } from "@/lib/auth/crypto";
import {
  SESSION_COOKIE_NAME,
  createSessionRecord,
  getAuthenticatedUser,
} from "@/lib/auth/session";
import { consumeOAuthState, upsertUser } from "@cloudforge/db";
import {
  exchangeOAuthCodeForTokens,
  fetchGitHubUserProfile,
  getGitHubAppConfig,
  getGitHubAppInstallUrl,
  listUserAuthorizedRepositories,
  syncUserGitHubInstallations,
} from "@/lib/github-app/client";
import { userInstallationsCacheTag } from "@/lib/server/session-cache";


export async function GET(req: Request) {
  const url = new URL(req.url);
  const config = getGitHubAppConfig(url.origin);

  if (!config) {
    return NextResponse.redirect(
      new URL(
        `/?auth_error=${encodeURIComponent("服务端未完成 GitHub App 配置")}`,
        url.origin
      )
    );
  }

  const oauthError = url.searchParams.get("error")?.trim();
  if (oauthError) {
    // 不回显 GitHub 传入的 error_description（可能是任意外部字符串），仅映射为固定中文文案 + 白名单内的短错误码
    const message =
      oauthError === "access_denied"
        ? "已取消 GitHub 授权（access_denied），请重新登录"
        : "GitHub 授权未完成，请重新登录";
    return NextResponse.redirect(
      new URL(`/?auth_error=${encodeURIComponent(message)}`, url.origin)
    );
  }

  const code = url.searchParams.get("code")?.trim();
  const state = url.searchParams.get("state")?.trim();
  const setupAction = url.searchParams.get("setup_action")?.trim();
  const installationId = url.searchParams.get("installation_id")?.trim();

  // 场景 1：已登录用户从 GitHub App 安装/更新仓库授权页面回调（不带 code，仅带 installation_id / setup_action）
  if (!code && (setupAction || installationId)) {
    const auth = await getAuthenticatedUser();
    if (auth) {
      try {
        await syncUserGitHubInstallations(auth.user.id, auth.userAccessToken);
        revalidateTag(userInstallationsCacheTag(auth.user.id), { expire: 0 });
      } catch {
        // 同步失败时仍返回首页，用户可点击刷新
      }
      const query =
        setupAction === "request" ? "github_requested=1" : "github_installed=1";
      return NextResponse.redirect(new URL(`/?${query}`, config.appUrl));
    }
    // 未登录时直接引导走一次 OAuth 登录
    return NextResponse.redirect(
      new URL("/api/auth/github/login", config.appUrl)
    );
  }

  if (!code) {
    return NextResponse.redirect(
      new URL(
        `/?auth_error=${encodeURIComponent("GitHub 回调缺少 code 参数")}`,
        config.appUrl
      )
    );
  }

  let returnTo = "/";
  // 任何换取 code 的路径都必须携带并成功消费 OAuth CSRF state。
  // setup_action 只影响后续跳转目标（安装结果提示 vs 应用首页），不得豁免 state 校验，
  // 否则攻击者可用 ?code=<攻击者 code>&setup_action=install 完成登录 CSRF。
  const consumed = state ? await consumeOAuthState(state) : null;
  if (!consumed) {
    return NextResponse.redirect(
      new URL(
        `/?auth_error=${encodeURIComponent(
          state
            ? "OAuth state 校验失败或已过期，请重新登录"
            : "缺少 OAuth CSRF state 参数"
        )}`,
        config.appUrl
      )
    );
  }
  returnTo = consumed.returnTo;

  // 二次防御：returnTo 仅允许同源的站内相对路径，避免历史 state 中残留的 "//evil.com" 等协议相对 URL 造成开放重定向
  if (returnTo.startsWith("/")) {
    try {
      const resolvedReturnTo = new URL(returnTo, config.appUrl);
      returnTo =
        resolvedReturnTo.origin === new URL(config.appUrl).origin
          ? `${resolvedReturnTo.pathname}${resolvedReturnTo.search}`
          : "/";
    } catch {
      returnTo = "/";
    }
  } else {
    returnTo = "/";
  }

  try {
    const redirectUri = `${config.appUrl}/api/auth/github/callback`;
    const tokens = await exchangeOAuthCodeForTokens({
      code,
      redirectUri,
      config,
    });

    const profile = await fetchGitHubUserProfile(tokens.accessToken);
    const userRow = await upsertUser({
      githubUserId: profile.id,
      login: profile.login,
      name: profile.name,
      avatarUrl: profile.avatar_url,
      email: profile.email,
      accessTokenEnc: encryptSecret(tokens.accessToken),
      refreshTokenEnc: tokens.refreshToken
        ? encryptSecret(tokens.refreshToken)
        : null,
      tokenExpiresAt: tokens.expiresAt,
    });

    let authorizedRepoCount = 0;
    let installationCount = 0;
    try {
      const synced = await listUserAuthorizedRepositories(
        userRow.id,
        tokens.accessToken
      );
      installationCount = synced.installations.length;
      authorizedRepoCount = synced.repositories.length;
    } catch {
      const installations = await syncUserGitHubInstallations(
        userRow.id,
        tokens.accessToken
      ).catch(() => []);
      installationCount = installations.length;
    }

    const { sessionId, expiresAt } = await createSessionRecord(userRow.id);
    revalidateTag(userInstallationsCacheTag(userRow.id), { expire: 0 });
    const installUrl = getGitHubAppInstallUrl(config.appSlug);

    // 参考 Codex / Antigravity 云端仓库授权流程：
    // 登录完成后若尚未安装 GitHub App 或未授权任何仓库，直接无缝跳转到 GitHub 仓库授权选择页（同时写入会话 Cookie）
    if (
      !setupAction &&
      installUrl &&
      (installationCount === 0 || authorizedRepoCount === 0)
    ) {
      const res = NextResponse.redirect(installUrl);
      res.cookies.set(SESSION_COOKIE_NAME, sessionId, {
        httpOnly: true,
        sameSite: "lax",
        secure: config.appUrl.startsWith("https://"),
        path: "/",
        expires: new Date(expiresAt),
      });
      return res;
    }

    const targetUrl = new URL(returnTo, config.appUrl);
    if (setupAction === "request") {
      targetUrl.searchParams.set("github_requested", "1");
    } else if (setupAction) {
      targetUrl.searchParams.set("github_installed", "1");
    }

    const res = NextResponse.redirect(targetUrl);
    res.cookies.set(SESSION_COOKIE_NAME, sessionId, {
      httpOnly: true,
      sameSite: "lax",
      secure: config.appUrl.startsWith("https://"),
      path: "/",
      expires: new Date(expiresAt),
    });
    return res;
  } catch (err) {
    console.error("[auth/github/callback] OAuth login failed:", err);
    const baseMsg = err instanceof Error ? err.message : "GitHub 登录失败";
    const cause =
      err instanceof Error && err.cause && typeof err.cause === "object"
        ? (err.cause as { code?: string; message?: string })
        : null;
    const causeCode = cause?.code ?? "";
    const msg =
      baseMsg === "fetch failed"
        ? causeCode === "UND_ERR_CONNECT_TIMEOUT" || causeCode === "ETIMEDOUT"
          ? `连接 GitHub 超时 (${causeCode})：若本地使用代理，请开启 TUN 模式或在启动前设置 NODE_USE_ENV_PROXY=1 与 HTTPS_PROXY`
          : causeCode
            ? `请求 GitHub 失败 (${causeCode}${cause?.message ? `: ${cause.message}` : ""})`
            : "请求 GitHub 失败（fetch failed），请检查本机网络或代理配置"
        : baseMsg;
    return NextResponse.redirect(
      new URL(`/?auth_error=${encodeURIComponent(msg)}`, config.appUrl)
    );
  }
}
