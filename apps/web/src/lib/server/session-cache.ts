import type { RepoContextSummary } from "@cloudforge/repo-context";
import type {
  CloudForgeUIMessage,
  ContextStatusData,
} from "@/lib/chat/types";
import type { GitHubPullRequestState } from "@/lib/code-agent/github";
import type { ChangedFileEntry } from "@cloudforge/sandbox/types";
import type { AgentInterruptPayload } from "@/lib/unified-agent/graph";
import type { SandboxMeta, SessionItem } from "@/lib/shared/session-types";

export interface ServerActiveRunHandle {
  runId: string;
  publicAccessToken: string;
  apiUrl: string;
  status: string;
}

export interface SessionDetailSnapshot {
  session: SessionItem;
  messages: CloudForgeUIMessage[];
  /** 待提交的本地工作区变更（对比 HEAD） */
  changedFiles: ChangedFileEntry[];
  diff: string;
  /** 整个工作分支相对基准主分支（baseBranch）的全部变更 */
  branchChangedFiles: ChangedFileEntry[];
  branchDiff: string;
  /** 本地未推送提交数 */
  unpushedCommitCount: number;
  /** 当前分支领先基准主分支提交数 */
  branchCommitCount: number;
  /** 最近一次生成的 Angular 规范建议 Commit Message */
  suggestedCommitMessage: string;
  pendingInterrupt: AgentInterruptPayload | null;
  sandboxMeta: SandboxMeta | null;
  activeRun: ServerActiveRunHandle | null;
  prState: GitHubPullRequestState | null;
  repoContext?: RepoContextSummary | null;
  contextStatus?: ContextStatusData | null;
}

/**
 * Next.js `"use cache"` 缓存标签生成器（禁止包含 Token、邮箱等敏感信息，仅使用稳定 ID）。
 */
export function conversationCacheTag(threadId: string): string {
  return `conversation:${threadId}`;
}

export function userInstallationsCacheTag(userId: string): string {
  return `user-installations:${userId}`;
}
