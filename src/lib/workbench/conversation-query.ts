import type { SessionDetailSnapshot } from "@/lib/server/session-cache";

export function conversationQueryKey(threadId: string) {
  return ["conversation", threadId] as const;
}

export class ConversationFetchError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ConversationFetchError";
    this.status = status;
  }
}

/**
 * 拉取会话完整快照（服务端底层走 Next.js `"use cache"` 检查点缓存）：
 * - 使用 GET Route Handler 以支持浏览器并发预取（悬停多个会话不阻塞 Server Action 队列）与 AbortSignal 自动取消；
 * - 返回与服务端完全一致的 `SessionDetailSnapshot` 强类型。
 */
export async function fetchConversationDetail(
  threadId: string,
  options?: { signal?: AbortSignal; fresh?: boolean }
): Promise<SessionDetailSnapshot> {
  const query = options?.fresh ? "?fresh=1" : "";
  const res = await fetch(
    `/api/agent/sessions/${encodeURIComponent(threadId)}${query}`,
    { signal: options?.signal }
  );

  if (!res.ok) {
    const payload = (await res.json().catch(() => ({}))) as { error?: string };
    throw new ConversationFetchError(
      payload.error || `加载会话失败 (HTTP ${res.status})`,
      res.status
    );
  }

  return (await res.json()) as SessionDetailSnapshot;
}

export function shouldRetryConversationQuery(
  failureCount: number,
  error: unknown
): boolean {
  if (
    error instanceof ConversationFetchError &&
    (error.status === 401 || error.status === 403 || error.status === 404)
  ) {
    return false;
  }
  return failureCount < 1;
}
