import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { parseGitHubRepoUrl } from "@/lib/code-agent/github";
import {
  listRepositoryBranches,
  mintRepoScopedTokenForUser,
} from "@/lib/github-app/client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return NextResponse.json({ error: "请先使用 GitHub 登录" }, { status: 401 });
  }

  const url = new URL(req.url);
  const rawRepo = url.searchParams.get("repo")?.trim() ?? "";
  if (!rawRepo) {
    return NextResponse.json({ error: "缺少 repo 参数" }, { status: 400 });
  }

  let parsedRepo: ReturnType<typeof parseGitHubRepoUrl>;
  try {
    parsedRepo = parseGitHubRepoUrl(rawRepo);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "无效的仓库名" },
      { status: 400 }
    );
  }

  const minted = await mintRepoScopedTokenForUser({
    userId: auth.user.id,
    userAccessToken: auth.userAccessToken,
    owner: parsedRepo.owner,
    repo: parsedRepo.repo,
  });

  if (!minted) {
    return NextResponse.json(
      { error: `仓库 ${parsedRepo.fullName} 未获得 GitHub App 授权` },
      { status: 403 }
    );
  }

  try {
    const branches = await listRepositoryBranches({
      owner: parsedRepo.owner,
      repo: parsedRepo.repo,
      token: minted.token,
    });
    return NextResponse.json({ branches });
  } catch (err) {
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : "获取分支列表失败",
      },
      { status: 500 }
    );
  }
}
