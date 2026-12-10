import type { CloudForgeUIMessage } from "@/lib/chat/types";
import type { GitHubPullRequestState } from "@/lib/code-agent/github";
import type { ChangedFileEntry } from "@/lib/sandbox/types";
import type { AgentInterruptPayload } from "@/lib/unified-agent/graph";
import type { SandboxMeta, SessionItem } from "@/stores/types";

export interface ServerActiveRunHandle {
  runId: string;
  publicAccessToken: string;
  apiUrl: string;
  status: string;
}

export interface SessionDetailSnapshot {
  session: SessionItem;
  messages: CloudForgeUIMessage[];
  changedFiles: ChangedFileEntry[];
  diff: string;
  pendingInterrupt: AgentInterruptPayload | null;
  sandboxMeta: SandboxMeta | null;
  activeRun: ServerActiveRunHandle | null;
  prState: GitHubPullRequestState | null;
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
