"use server";

import { z } from "zod";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { parseGitHubRepoUrl } from "@/lib/code-agent/github";
import {
  type AuthorizedRepository,
  type RepositoryBranch,
  listRepositoryBranches,
  listUserAuthorizedRepositories,
  mintRepoScopedTokenForUser,
} from "@/lib/github-app/client";

const repoFullNameSchema = z.string().trim().min(1, "缺少仓库名称");

export type ListAuthorizedReposActionResult =
  | {
      ok: true;
      repositories: AuthorizedRepository[];
    }
  | {
      ok: false;
      error: string;
    };

export async function listAuthorizedReposAction(): Promise<ListAuthorizedReposActionResult> {
  const auth = await getAuthenticatedUser();
  if (!auth) {
    return { ok: false, error: "请先使用 GitHub 登录" };
  }

  try {
    const { repositories } = await listUserAuthorizedRepositories(
      auth.user.id,
      auth.userAccessToken
    );
    return { ok: true, repositories };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error ? err.message : "拉取 GitHub 授权仓库列表失败",
    };
  }
}

export type ListRepoBranchesActionResult =
  | {
      ok: true;
      branches: RepositoryBranch[];
    }
  | {
      ok: false;
      error: string;
    };

export async function listRepoBranchesAction(
  repoFullName: string
): Promise<ListRepoBranchesActionResult> {
  const parsedInput = repoFullNameSchema.safeParse(repoFullName);
  if (!parsedInput.success) {
    return { ok: false, error: "缺少 repo 参数" };
  }

  const auth = await getAuthenticatedUser();
  if (!auth) {
    return { ok: false, error: "请先使用 GitHub 登录" };
  }

  let parsedRepo: ReturnType<typeof parseGitHubRepoUrl>;
  try {
    parsedRepo = parseGitHubRepoUrl(parsedInput.data);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "无效的仓库名",
    };
  }

  const minted = await mintRepoScopedTokenForUser({
    userId: auth.user.id,
    userAccessToken: auth.userAccessToken,
    owner: parsedRepo.owner,
    repo: parsedRepo.repo,
  });

  if (!minted) {
    return {
      ok: false,
      error: `仓库 ${parsedRepo.fullName} 未获得 GitHub App 授权`,
    };
  }

  try {
    const branches = await listRepositoryBranches({
      owner: parsedRepo.owner,
      repo: parsedRepo.repo,
      token: minted.token,
    });
    return { ok: true, branches };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "获取分支列表失败",
    };
  }
}
