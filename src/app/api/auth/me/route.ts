import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { isDatabaseConfigured, listUserInstallations } from "@/lib/db";
import {
  getAppUrl,
  getGitHubAppConfig,
  getGitHubAppInstallUrl,
  getGitHubAppMissingVars,
} from "@/lib/github-app/client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const config = getGitHubAppConfig(url.origin);
  const dbConfigured = isDatabaseConfigured();
  const missingVars = [
    ...(dbConfigured ? [] : ["DATABASE_URL"]),
    ...getGitHubAppMissingVars(),
  ];
  const appUrl = getAppUrl(url.origin);

  const auth = dbConfigured ? await getAuthenticatedUser() : null;
  const installations = auth ? await listUserInstallations(auth.user.id) : [];

  return NextResponse.json({
    configured: Boolean(config) && dbConfigured && missingVars.length === 0,
    dbConfigured,
    missingVars,
    appUrl,
    callbackUrl: `${appUrl}/api/auth/github/callback`,
    webhookUrl: `${appUrl}/api/github/webhook`,
    appSlug: config?.appSlug ?? null,
    installUrl: getGitHubAppInstallUrl(config?.appSlug),
    user: auth?.user ?? null,
    installations: installations.map((inst) => ({
      installationId: inst.installation_id,
      accountLogin: inst.account_login,
      accountType: inst.account_type,
      accountAvatarUrl: inst.account_avatar_url,
      repositorySelection: inst.repository_selection,
    })),
  });
}
