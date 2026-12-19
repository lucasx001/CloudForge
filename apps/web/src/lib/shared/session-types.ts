import type { GitHubPullRequestState } from "@/lib/code-agent/github";

export interface AuthMeResponse {
  configured: boolean;
  dbConfigured: boolean;
  missingVars: string[];
  appUrl: string;
  callbackUrl: string;
  webhookUrl: string;
  appSlug: string | null;
  installUrl: string | null;
  user: {
    id: string;
    githubUserId: number;
    login: string;
    name: string | null;
    avatarUrl: string | null;
    email: string | null;
  } | null;
  installations: Array<{
    installationId: number;
    accountLogin: string;
    accountType: string;
    accountAvatarUrl: string | null;
    repositorySelection: string;
  }>;
}

export interface SessionItem {
  id: string;
  repoFullName: string;
  baseBranch: string | null;
  workBranch: string | null;
  sandboxId: string | null;
  taskPrompt: string;
  status: string;
  activeRunId?: string | null;
  prUrl: string | null;
  prNumber: number | null;
  prState?: GitHubPullRequestState | null;
  createdAt: number;
  updatedAt: number;
}

export interface SandboxMeta {
  sandboxId: string;
  repoFullName: string;
  baseBranch: string;
  workBranch: string;
}
