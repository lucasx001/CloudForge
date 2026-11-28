import { NextResponse } from "next/server";
import { randomTokenHex } from "@/lib/auth/crypto";
import { isDatabaseConfigured, saveOAuthState } from "@/lib/db";
import {
  getGitHubAppConfig,
  getGitHubAppMissingVars,
} from "@/lib/github-app/client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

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

  const returnToRaw = url.searchParams.get("returnTo") ?? "/";
  const returnTo = returnToRaw.startsWith("/") ? returnToRaw : "/";

  const state = randomTokenHex(24);
  await saveOAuthState(state, returnTo);

  const redirectUri = `${config.appUrl}/api/auth/github/callback`;
  const authorizeUrl = new URL("https://github.com/login/oauth/authorize");
  authorizeUrl.searchParams.set("client_id", config.clientId);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("state", state);

  return NextResponse.redirect(authorizeUrl);
}
