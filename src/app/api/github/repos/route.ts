import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import {
  getGitHubAppConfig,
  getGitHubAppInstallUrl,
  listUserAuthorizedRepositories,
} from "@/lib/github-app/client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const auth = await getAuthenticatedUser(req);
  if (!auth) {
    return NextResponse.json({ error: "请先使用 GitHub 登录" }, { status: 401 });
  }

  const url = new URL(req.url);
  const config = getGitHubAppConfig(url.origin);

  try {
    const { installations, repositories } = await listUserAuthorizedRepositories(
      auth.user.id,
      auth.userAccessToken
    );

    return NextResponse.json({
      installUrl: getGitHubAppInstallUrl(config?.appSlug),
      installations: installations.map((inst) => ({
        installationId: inst.installation_id,
        accountLogin: inst.account_login,
        accountType: inst.account_type,
        accountAvatarUrl: inst.account_avatar_url,
        repositorySelection: inst.repository_selection,
      })),
      repositories,
    });
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : "拉取 GitHub 授权仓库列表失败",
      },
      { status: 500 }
    );
  }
}
