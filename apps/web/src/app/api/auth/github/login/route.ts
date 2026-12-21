import { NextResponse } from "next/server";
import { randomTokenHex } from "@/lib/auth/crypto";
import { isDatabaseConfigured, saveOAuthState } from "@cloudforge/db";
import {
  getGitHubAppConfig,
  getGitHubAppInstallUrl,
  getGitHubAppMissingVars,
} from "@/lib/github-app/client";


export async function GET(req: Request) {
  const url = new URL(req.url);
  const config = getGitHubAppConfig(url.origin);

  if (!isDatabaseConfigured()) {
    return NextResponse.redirect(
      new URL(
        `/?auth_error=${encodeURIComponent("请先配置 Neon PostgreSQL 环境变量 DATABASE_URL")}`,
        url.origin
      )
    );
  }

  if (!config) {
    const missing = getGitHubAppMissingVars().join(",");
    return NextResponse.redirect(
      new URL(
        `/?auth_error=${encodeURIComponent(`GitHub App 未配置完整，缺少：${missing}`)}`,
        url.origin
      )
    );
  }

  const returnToRaw = url.searchParams.get("returnTo")?.trim() || "/";
  let returnTo = "/";
  if (returnToRaw.startsWith("/")) {
    try {
      const resolved = new URL(returnToRaw, config.appUrl);
      // 必须与 APP_URL 同源，防止 "//evil.com" 这类协议相对 URL 跳出站点（开放重定向）
      if (resolved.origin === new URL(config.appUrl).origin) {
        returnTo = `${resolved.pathname}${resolved.search}`;
      }
    } catch {
      returnTo = "/";
    }
  }
  const intent = url.searchParams.get("intent")?.trim();

  const state = randomTokenHex(24);
  await saveOAuthState(state, returnTo);

  // 直接进入 GitHub App 安装与仓库授权页（需在 GitHub App 设置中勾选 Request user authorization (OAuth) during installation）
  if (intent === "install") {
    const installBase = getGitHubAppInstallUrl(config.appSlug);
    if (installBase) {
      const installUrl = new URL(installBase);
      installUrl.searchParams.set("state", state);
      return NextResponse.redirect(installUrl);
    }
  }

  // 默认先完成 OAuth 身份认证；若 callback 检测到用户尚未授权任何仓库，将自动无缝串联跳转到 GitHub App 仓库选择页
  const redirectUri = `${config.appUrl}/api/auth/github/callback`;
  const authorizeUrl = new URL("https://github.com/login/oauth/authorize");
  authorizeUrl.searchParams.set("client_id", config.clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("state", state);

  return NextResponse.redirect(authorizeUrl);
}
