"use client";

import { Chat, useChat } from "@ai-sdk/react";
import { useQueryClient } from "@tanstack/react-query";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cancelAgentRunAction } from "@/actions/agent";
import { deleteSessionAction, reopenClosedPrAction } from "@/actions/sessions";
import { preloadTimelineRow } from "@/components/workbench/conversation-timeline";
import type { CloudForgeUIMessage } from "@/lib/chat/types";
import type { AuthorizedRepository } from "@/lib/github-app/client";
import type { SessionDetailSnapshot } from "@/lib/server/session-cache";
import type {
  AgentInterruptPayload,
  ClarificationAnswerItem,
} from "@/lib/unified-agent/graph";
import { parseSlashCommand } from "@/lib/workbench/commands";
import {
  conversationQueryKey,
  fetchConversationDetail,
} from "@/lib/workbench/conversation-query";
import { formatChatError } from "@/lib/workbench/errors";
import { TriggerChatTransport } from "@/lib/workbench/trigger-chat-transport";
import type { SandboxMeta, SessionItem } from "@/stores/types";
import { useWorkbenchStoreApi } from "@/stores/workbench-store-provider";

export type PublishResumeAction = "approve_pr" | "revise" | "finish";
export type PlanReviewResumeAction =
  | "approve_plan"
  | "revise_plan"
  | "cancel_plan";

interface SessionStreamEvent {
  type: "created" | "status" | "ready" | "error";
  session?: SessionItem;
  phase?: "creating_sandbox" | "cloning";
  sandboxId?: string;
  message?: string;
  sandboxMeta?: SandboxMeta;
  error?: string;
}

interface ChatPoolEntry {
  threadId: string;
  chat: Chat<CloudForgeUIMessage>;
  unsubscribeMessages: () => void;
  lastTouchedAt: number;
}

const MAX_IDLE_CHAT_INSTANCES = 12;
const STREAM_CACHE_SYNC_THROTTLE_MS = 300;
const PREFETCH_STALE_TIME_MS = 30_000;

function formatClarificationUserDisplay(
  interrupt: Extract<AgentInterruptPayload, { kind: "clarification" }>,
  answers: ClarificationAnswerItem[],
  note?: string
): string {
  const answerMap = new Map(answers.map((a) => [a.questionId, a]));
  const lines: string[] = [];

  for (let i = 0; i < interrupt.questions.length; i += 1) {
    const q = interrupt.questions[i];
    const ans = answerMap.get(q.id);
    if (!ans || (ans.selectedKeys.length === 0 && !ans.customText?.trim())) {
      lines.push(`${i + 1}. ${q.question} → 由 Agent 按推荐方案决定`);
      continue;
    }

    const parts: string[] = [];
    if (ans.selectedKeys.length > 0) {
      const labels = ans.selectedKeys.map((k) => {
        const found = q.options.find(
          (o) => o.key.toUpperCase() === k.toUpperCase()
        );
        return found ? `${found.key}. ${found.label}` : k;
      });
      parts.push(labels.join("、"));
    }
    if (ans.customText?.trim()) {
      parts.push(ans.customText.trim());
    }
    lines.push(
      `${i + 1}. ${q.question} → ${parts.join("（补充：")}${ans.selectedKeys.length > 0 && ans.customText?.trim() ? "）" : ""}`
    );
  }

  if (note?.trim()) {
    lines.push(`补充说明：${note.trim()}`);
  }

  return lines.join("\n");
}

function isChatBusy(chat: Chat<CloudForgeUIMessage> | undefined): boolean {
  if (!chat) return false;
  return chat.status === "submitted" || chat.status === "streaming";
}

/**
 * 多会话并发 `Chat` 实例池 + 实时 TanStack Query 缓存同步：
 * - 每个 `threadId` 拥有独立的 `@ai-sdk/react` `Chat` 实例，切走会话时 **不再 `stop()` 断流**；
 * - 后台运行中的会话持续消费 Trigger.dev Realtime Stream，并按 300ms 节流及关键事件（diff/interrupt/pr/finish）实时写入 `QueryCache`；
 * - 切回运行中或刚在后台跑完的会话时，UI 直接绑定对应活 `Chat` 实例，0ms 展示最新逐字进度，无需重连与从头重放。
 */
export function useWorkbenchChat() {
  const router = useRouter();
  const params = useParams<{ threadId?: string }>();
  const queryClient = useQueryClient();
  const storeApi = useWorkbenchStoreApi();

  const routeThreadId =
    typeof params?.threadId === "string" && params.threadId
      ? decodeURIComponent(params.threadId)
      : null;

  // 新建会话在等待 DB `created` 落库并 router.push 之前的临时绑定 ID
  const [creatingThreadId, setCreatingThreadId] = useState<string | null>(null);
  const pendingCreateNavigationRef = useRef<string | null>(null);

  // 按 threadId 管理独立的 AI SDK Chat 实例池（仅在删除/登出/超上限空闲回收时销毁）
  const chatPoolRef = useRef<Map<string, ChatPoolEntry>>(new Map());
  // 记录曾发生过异常中断/后台未同步完的会话，供后台 refetch 决定是否绕过服务端短缓存
  const dirtyThreadsRef = useRef<Set<string>>(new Set());
  // 记录由本 Hook 主动写入 QueryCache 的快照引用，避免当前活跃会话回环重复水合
  const lastWrittenSnapshotsRef = useRef<Map<string, SessionDetailSnapshot>>(
    new Map()
  );
  // 记录已提示过「PR 已合并」Toast 的会话，避免来回切换重复弹窗
  const mergedToastShownRef = useRef<Set<string>>(new Set());
  const initControllersRef = useRef<Map<string, AbortController>>(new Map());

  const activeBindThreadId = routeThreadId ?? creatingThreadId;

  /**
   * 原子更新指定会话在 TanStack Query 缓存中的快照（前台/后台会话通用）。
   */
  const updateQueryCacheSnapshot = useCallback(
    (
      threadId: string,
      patch?: {
        session?: SessionItem;
        sessionPatch?: Partial<SessionItem>;
        messages?: CloudForgeUIMessage[];
        changedFiles?: SessionDetailSnapshot["changedFiles"];
        diff?: string;
        pendingInterrupt?: AgentInterruptPayload | null;
        sandboxMeta?: SandboxMeta | null;
        prState?: SessionDetailSnapshot["prState"];
      }
    ) => {
      const state = storeApi.getState();
      const existing = queryClient.getQueryData<SessionDetailSnapshot>(
        conversationQueryKey(threadId)
      );
      const storeSession = state.sessions.find((s) => s.id === threadId);
      const baseSession = patch?.session ?? storeSession ?? existing?.session;
      if (!baseSession) return;

      const nextSession: SessionItem = patch?.sessionPatch
        ? { ...baseSession, ...patch.sessionPatch }
        : baseSession;

      const poolChat = chatPoolRef.current.get(threadId)?.chat;
      const isCurrent = state.threadId === threadId;

      const nextMessages =
        patch?.messages ??
        (poolChat && poolChat.messages.length > 0
          ? [...poolChat.messages]
          : existing?.messages ?? []);

      const snapshot: SessionDetailSnapshot = {
        session: nextSession,
        messages: nextMessages,
        changedFiles:
          patch?.changedFiles !== undefined
            ? patch.changedFiles
            : isCurrent
              ? state.changedFiles
              : (existing?.changedFiles ?? []),
        diff:
          patch?.diff !== undefined
            ? patch.diff
            : isCurrent
              ? state.diffText
              : (existing?.diff ?? ""),
        pendingInterrupt:
          patch?.pendingInterrupt !== undefined
            ? patch.pendingInterrupt
            : isCurrent
              ? state.pendingInterrupt
              : (existing?.pendingInterrupt ?? null),
        sandboxMeta:
          patch?.sandboxMeta !== undefined
            ? patch.sandboxMeta
            : isCurrent
              ? state.sandboxMeta
              : (existing?.sandboxMeta ?? null),
        activeRun: null,
        prState:
          patch?.prState !== undefined
            ? patch.prState
            : isCurrent
              ? state.activePrState
              : (nextSession.prState ?? existing?.prState ?? null),
      };

      lastWrittenSnapshotsRef.current.set(threadId, snapshot);
      queryClient.setQueryData(conversationQueryKey(threadId), snapshot);
    },
    [queryClient, storeApi]
  );

  const pruneIdleChatInstances = useCallback((keepThreadId: string | null) => {
    const pool = chatPoolRef.current;
    if (pool.size <= MAX_IDLE_CHAT_INSTANCES) return;

    const idleEntries = Array.from(pool.values())
      .filter(
        (entry) =>
          entry.threadId !== keepThreadId && !isChatBusy(entry.chat)
      )
      .sort((a, b) => a.lastTouchedAt - b.lastTouchedAt);

    let excess = pool.size - MAX_IDLE_CHAT_INSTANCES;
    for (const entry of idleEntries) {
      if (excess <= 0) break;
      entry.unsubscribeMessages();
      pool.delete(entry.threadId);
      excess -= 1;
    }
  }, []);

  const transport = useMemo(
    () =>
      new TriggerChatTransport({
        onRunStarted: ({ threadId, runId }) => {
          const store = storeApi.getState();
          if (threadId) {
            store.patchLocalSession(threadId, {
              status: "running",
              activeRunId: runId,
              updatedAt: Date.now(),
            });
            updateQueryCacheSnapshot(threadId, {
              sessionPatch: {
                status: "running",
                activeRunId: runId,
                updatedAt: Date.now(),
              },
            });
          }
          if (store.threadId === threadId) {
            store.setActiveRunId(runId);
          }
        },
        onRunStatusChange: ({ threadId, status: runStatus }) => {
          const store = storeApi.getState();
          if (store.threadId !== threadId) return;
          if (
            runStatus === "QUEUED" ||
            runStatus === "PENDING_VERSION" ||
            runStatus === "DEQUEUED"
          ) {
            store.setPhaseBanner(
              "云端任务已入队，正在启动 Trigger.dev Worker..."
            );
          }
        },
        onRunClosed: ({ threadId, runId }) => {
          const store = storeApi.getState();
          if (store.threadId === threadId && store.activeRunId === runId) {
            store.setActiveRunId(null);
          }
        },
        onPrBlocked: ({ threadId, code, prUrl, prNumber, message }) => {
          const store = storeApi.getState();
          const nextStatus = code === "PR_MERGED" ? "pr_merged" : "pr_closed";
          const nextPrState = code === "PR_MERGED" ? "merged" : "closed";

          if (threadId) {
            dirtyThreadsRef.current.add(threadId);
            const sessionPatch: Partial<SessionItem> = {
              status: nextStatus,
              prState: nextPrState,
              sandboxId: null,
              activeRunId: null,
              ...(prUrl ? { prUrl } : {}),
              ...(prNumber ? { prNumber } : {}),
            };
            store.patchLocalSession(threadId, sessionPatch);
            updateQueryCacheSnapshot(threadId, {
              sessionPatch,
              sandboxMeta: null,
              pendingInterrupt: null,
              prState: nextPrState,
            });
          }

          if (store.threadId === threadId) {
            store.setSandboxMeta(null);
            store.setActivePrInfo({
              prUrl: prUrl ?? store.activePrUrl,
              prNumber: prNumber ?? store.activePrNumber,
              prState: nextPrState,
            });
            store.setPhaseBanner(message);
            if (code === "PR_MERGED") {
              store.pushToast({
                kind: "info",
                position: "top-center",
                durationMs: 6000,
                text: prNumber
                  ? `PR #${prNumber} 已合并，当前会话已完成并销毁沙箱，无法继续修改。`
                  : "该会话关联的 PR 已合并，当前会话已完成，无法继续修改。",
              });
            } else {
              store.setClosedPrDialogOpen(true);
            }
          }
        },
      }),
    [storeApi, updateQueryCacheSnapshot]
  );

  // 空闲占位 Chat 实例（位于首页 `/` 时使用）
  const idleChat = useMemo(
    () =>
      new Chat<CloudForgeUIMessage>({
        id: "__cloudforge_idle__",
        transport,
      }),
    [transport]
  );

  const getOrCreateChat = useCallback(
    (threadId: string): Chat<CloudForgeUIMessage> => {
      const existing = chatPoolRef.current.get(threadId);
      if (existing) {
        existing.lastTouchedAt = Date.now();
        return existing.chat;
      }

      const cachedMessages =
        queryClient.getQueryData<SessionDetailSnapshot>(
          conversationQueryKey(threadId)
        )?.messages ?? [];

      const chat = new Chat<CloudForgeUIMessage>({
        id: threadId,
        transport,
        messages: cachedMessages,
        onData: (part) => {
          const store = storeApi.getState();
          const isCurrent = store.threadId === threadId;

          if (part.type === "data-meta") {
            if (isCurrent) {
              store.applyMeta(part.data);
            }
            return;
          }

          if (part.type === "data-turn-mode") {
            if (isCurrent) {
              store.applyTurnMode(part.data.mode);
            }
            return;
          }

          if (part.type === "data-status") {
            if (isCurrent && part.data.message) {
              store.setPhaseBanner(part.data.message);
            }
            return;
          }

          if (part.type === "data-sandbox") {
            const sessionPatch: Partial<SessionItem> = {
              sandboxId: part.data.sandboxId,
              baseBranch: part.data.baseBranch,
              workBranch: part.data.workBranch,
            };
            store.patchLocalSession(threadId, sessionPatch);
            if (isCurrent) {
              store.setSandboxMeta(part.data);
            }
            updateQueryCacheSnapshot(threadId, {
              sessionPatch,
              sandboxMeta: part.data,
              messages: [...chat.messages],
            });
            return;
          }

          if (part.type === "data-diff") {
            const nextFiles = part.data.changedFiles ?? [];
            const nextDiff = part.data.diff ?? "";
            const hasDiff = nextFiles.length > 0 || Boolean(nextDiff.trim());
            if (isCurrent) {
              store.applyDiff(nextFiles, nextDiff);
            } else if (hasDiff) {
              store.setDiffPanelOpen(true, threadId);
            }
            updateQueryCacheSnapshot(threadId, {
              changedFiles: nextFiles,
              diff: nextDiff,
              messages: [...chat.messages],
            });
            return;
          }

          if (part.type === "data-interrupt") {
            const payload = part.data.payload;
            const nextStatus =
              payload.kind === "clarification"
                ? "awaiting_clarification"
                : payload.kind === "plan_review"
                  ? "awaiting_plan_review"
                  : "awaiting_approval";
            const now = Date.now();

            if (isCurrent) {
              store.applyInterrupt(payload);
            } else {
              if (payload.kind === "publish_pr") {
                store.setDiffPanelOpen(true, threadId);
              }
              store.patchLocalSession(threadId, {
                status: nextStatus,
                activeRunId: null,
                updatedAt: now,
                ...(payload.kind === "publish_pr" && payload.existingPrNumber
                  ? {
                      prNumber: payload.existingPrNumber,
                      prUrl: payload.existingPrUrl ?? undefined,
                      prState: "open",
                    }
                  : {}),
              });
            }

            updateQueryCacheSnapshot(threadId, {
              sessionPatch: {
                status: nextStatus,
                activeRunId: null,
                updatedAt: now,
              },
              pendingInterrupt: payload,
              ...(payload.kind === "publish_pr"
                ? {
                    changedFiles: payload.changedFiles ?? [],
                    diff: payload.diff ?? "",
                  }
                : {}),
              messages: [...chat.messages],
            });
            void store.loadSessions();
            return;
          }

          if (part.type === "data-plan-doc") {
            if (store.previewPlanDocByThread[threadId]) {
              store.openPlanDocPreview(part.data, threadId);
            }
            return;
          }

          if (part.type === "data-pr") {
            const sessionPatch: Partial<SessionItem> = {
              status: "pr_open",
              prUrl: part.data.prUrl,
              prNumber: part.data.prNumber,
              prState: "open",
              updatedAt: Date.now(),
            };
            if (isCurrent) {
              store.setActivePrInfo({
                prUrl: part.data.prUrl,
                prNumber: part.data.prNumber,
                prState: "open",
              });
            } else {
              store.setDiffPanelOpen(false, threadId);
            }
            store.patchLocalSession(threadId, sessionPatch);
            updateQueryCacheSnapshot(threadId, {
              sessionPatch,
              prState: "open",
              pendingInterrupt: null,
              changedFiles: [],
              diff: "",
              messages: [...chat.messages],
            });
            void store.loadSessions();
          }
        },
        onFinish: ({ isAbort, isError }) => {
          const store = storeApi.getState();
          const isCurrent = store.threadId === threadId;

          if (isCurrent) {
            store.finishTurn({ isAbort, isError });
          }

          if (isAbort || isError) {
            dirtyThreadsRef.current.add(threadId);
          } else {
            dirtyThreadsRef.current.delete(threadId);
          }

          const latestSession = storeApi
            .getState()
            .sessions.find((s) => s.id === threadId);
          const nextStatus =
            !isAbort &&
            !isError &&
            latestSession?.status === "running"
              ? latestSession.prNumber
                ? "pr_open"
                : "ready"
              : latestSession?.status;

          if (nextStatus && nextStatus !== latestSession?.status) {
            storeApi.getState().patchLocalSession(threadId, {
              status: nextStatus,
              activeRunId: null,
              updatedAt: Date.now(),
            });
          }

          updateQueryCacheSnapshot(threadId, {
            sessionPatch: {
              ...(nextStatus ? { status: nextStatus } : {}),
              activeRunId: null,
              updatedAt: Date.now(),
            },
            messages: [...chat.messages],
          });

          pruneIdleChatInstances(storeApi.getState().threadId);
          void storeApi.getState().loadSessions();
        },
        onError: (err) => {
          const store = storeApi.getState();
          dirtyThreadsRef.current.add(threadId);
          if (store.threadId === threadId) {
            store.setActiveTurnMode(null);
            store.setActiveRunId(null);
            store.setPhaseBanner(`执行出错：${formatChatError(err)}`);
          }
          store.patchLocalSession(threadId, {
            status: "failed",
            activeRunId: null,
            updatedAt: Date.now(),
          });
          updateQueryCacheSnapshot(threadId, {
            sessionPatch: {
              status: "failed",
              activeRunId: null,
              updatedAt: Date.now(),
            },
            messages: [...chat.messages],
          });
          void store.loadSessions();
        },
      });

      // 实时流式增量按 300ms 节流同步进对应会话的 TanStack Query 缓存（前后台会话统一生效）
      const unsubscribeMessages = chat["~registerMessagesCallback"](() => {
        if (chat.messages.length === 0) return;
        updateQueryCacheSnapshot(threadId, {
          messages: [...chat.messages],
        });
      }, STREAM_CACHE_SYNC_THROTTLE_MS);

      chatPoolRef.current.set(threadId, {
        threadId,
        chat,
        unsubscribeMessages,
        lastTouchedAt: Date.now(),
      });

      pruneIdleChatInstances(threadId);
      return chat;
    },
    [pruneIdleChatInstances, queryClient, storeApi, transport, updateQueryCacheSnapshot]
  );

  const disposeChatInstance = useCallback((threadId: string) => {
    const entry = chatPoolRef.current.get(threadId);
    if (!entry) return;
    entry.unsubscribeMessages();
    if (isChatBusy(entry.chat)) {
      void entry.chat.stop();
    }
    chatPoolRef.current.delete(threadId);
  }, []);

  const disposeAllChatInstances = useCallback(() => {
    for (const entry of chatPoolRef.current.values()) {
      entry.unsubscribeMessages();
      if (isChatBusy(entry.chat)) {
        void entry.chat.stop();
      }
    }
    chatPoolRef.current.clear();
  }, []);

  const activeChat = activeBindThreadId
    ? getOrCreateChat(activeBindThreadId)
    : idleChat;

  const {
    messages,
    status,
    error,
    sendMessage,
    resumeStream,
    stop,
    setMessages,
    clearError,
  } = useChat<CloudForgeUIMessage>({
    chat: activeChat,
    throttle: 50,
  });

  const running = status === "submitted" || status === "streaming";
  const runningRef = useRef(running);
  runningRef.current = running;

  // 仅当存在「未在本标签页池中活跃消费流」的后台运行中会话（如跨标签/刷新前遗留）时，轻度轮询刷新左侧状态徽章
  useEffect(() => {
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    const hasUntrackedBackgroundRunningSession = () => {
      const state = storeApi.getState();
      return state.sessions.some((s) => {
        if (s.id === state.threadId) return false;
        if (s.status !== "running" && !s.activeRunId) return false;
        const poolEntry = chatPoolRef.current.get(s.id);
        return !isChatBusy(poolEntry?.chat);
      });
    };

    const syncPolling = () => {
      const shouldPoll = hasUntrackedBackgroundRunningSession();
      if (shouldPoll && pollTimer === null) {
        pollTimer = setInterval(() => {
          if (document.visibilityState !== "visible") return;
          if (!hasUntrackedBackgroundRunningSession()) {
            if (pollTimer !== null) {
              clearInterval(pollTimer);
              pollTimer = null;
            }
            return;
          }
          void storeApi.getState().loadSessions();
        }, 5000);
      } else if (!shouldPoll && pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const handleVisibilityChange = () => {
      if (
        document.visibilityState === "visible" &&
        hasUntrackedBackgroundRunningSession()
      ) {
        void storeApi.getState().loadSessions();
      }
    };

    syncPolling();
    const unsubscribe = storeApi.subscribe(syncPolling);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (pollTimer !== null) {
        clearInterval(pollTimer);
      }
    };
  }, [storeApi]);

  const isInitializingSession = useCallback(
    (threadId: string) => initControllersRef.current.has(threadId),
    []
  );

  const isThreadStreaming = useCallback((threadId: string) => {
    const entry = chatPoolRef.current.get(threadId);
    return isChatBusy(entry?.chat);
  }, []);

  const shouldBypassServerCache = useCallback(
    (threadId: string) => {
      if (dirtyThreadsRef.current.has(threadId)) return true;
      const meta = storeApi
        .getState()
        .sessions.find((s) => s.id === threadId);
      return Boolean(
        meta && (meta.status === "running" || Boolean(meta.activeRunId))
      );
    },
    [storeApi]
  );

  const waitForPendingDispatch = useCallback(
    async (threadId: string) => {
      await transport.waitForPendingDispatch(threadId);
    },
    [transport]
  );

  /**
   * 侧边栏鼠标悬停/聚焦预取：同时预加载 TimelineRow 代码分片与 TanStack Query 会话缓存（30s 去重）。
   */
  const prefetchConversation = useCallback(
    (sessionId: string) => {
      preloadTimelineRow();
      if (initControllersRef.current.has(sessionId)) return;
      if (isChatBusy(chatPoolRef.current.get(sessionId)?.chat)) return;
      void queryClient.prefetchQuery({
        queryKey: conversationQueryKey(sessionId),
        queryFn: ({ signal }) => fetchConversationDetail(sessionId, { signal }),
        staleTime: PREFETCH_STALE_TIME_MS,
      });
    },
    [queryClient]
  );

  /**
   * 侧边栏点击 `<Link href="/conversations/[id]">` 瞬间执行：
   * - **不再中断旧会话的流**：旧会话的 `Chat` 实例继续在后台消费 Trigger.dev 实时流并实时更新 QueryCache；
   * - 目标会话若已在池中或 QueryCache 中，0ms 同步切换 Zustand 元信息与 Diff/中断状态。
   */
  const prepareSessionSwitch = useCallback(
    (targetSessionId: string) => {
      const store = storeApi.getState();
      if (store.threadId === targetSessionId) {
        store.setSidebarOpen(false);
        return;
      }

      // 将离开的会话当前状态再刷一次入 QueryCache（不断流）
      if (store.threadId) {
        store.closePlanDocPreview(store.threadId);
        const leavingChat = chatPoolRef.current.get(store.threadId)?.chat;
        updateQueryCacheSnapshot(store.threadId, {
          ...(leavingChat ? { messages: [...leavingChat.messages] } : {}),
        });
      }

      const targetChat = getOrCreateChat(targetSessionId);
      const cached = queryClient.getQueryData<SessionDetailSnapshot>(
        conversationQueryKey(targetSessionId)
      );
      const localMeta = store.sessions.find((s) => s.id === targetSessionId);

      if (cached) {
        const mergedSession =
          localMeta && localMeta.updatedAt > cached.session.updatedAt
            ? localMeta
            : cached.session;
        store.hydrateActiveSession({
          session: mergedSession,
          sandboxMeta: cached.sandboxMeta,
          changedFiles: cached.changedFiles ?? [],
          diffText: cached.diff ?? "",
          pendingInterrupt: cached.pendingInterrupt ?? null,
        });
        if (!isChatBusy(targetChat) && cached.messages.length > 0) {
          targetChat.messages = cached.messages;
        }
        return;
      }

      if (localMeta) {
        const localSandboxMeta =
          localMeta.sandboxId && localMeta.workBranch
            ? {
                sandboxId: localMeta.sandboxId,
                repoFullName: localMeta.repoFullName,
                baseBranch: localMeta.baseBranch || "main",
                workBranch: localMeta.workBranch,
              }
            : null;
        store.hydrateActiveSession({
          session: localMeta,
          sandboxMeta: localSandboxMeta,
          changedFiles: [],
          diffText: "",
          pendingInterrupt: null,
        });
      }
    },
    [getOrCreateChat, queryClient, storeApi, updateQueryCacheSnapshot]
  );

  /**
   * 由 `ConversationRouteView` 中的 `useQuery` 回调同步到 Zustand 与目标 `Chat` 实例：
   * - 若目标 `Chat` 实例正在后台/前台消费实时流，绝不用较旧的 HTTP 快照覆盖流式进度；
   * - 若是硬刷新后检测到 `data.activeRun`，自动挂载目标 `Chat` 实例重连 Trigger.dev 流。
   */
  const syncConversationSnapshot = useCallback(
    (
      data: SessionDetailSnapshot,
      options?: { isFreshServerData?: boolean }
    ) => {
      const sessionId = data.session.id;
      const store = storeApi.getState();

      if (initControllersRef.current.has(sessionId)) {
        return;
      }

      const targetChat = getOrCreateChat(sessionId);

      // 目标会话正在本标签页实时消费流，直接以活 Chat 实例为准，禁止覆盖
      if (isChatBusy(targetChat)) {
        if (store.threadId !== sessionId) {
          store.hydrateActiveSession({
            session: data.session,
            sandboxMeta: data.sandboxMeta,
            changedFiles: data.changedFiles ?? [],
            diffText: data.diff ?? "",
            pendingInterrupt: data.pendingInterrupt ?? null,
          });
        }
        return;
      }

      // 忽略本 Hook 刚为当前活跃会话写入 QueryCache 的同一份引用，避免重复水合
      if (
        store.threadId === sessionId &&
        lastWrittenSnapshotsRef.current.get(sessionId) === data
      ) {
        return;
      }

      const latest = storeApi.getState();
      latest.upsertLocalSession(data.session);
      latest.hydrateActiveSession({
        session: data.session,
        sandboxMeta: data.sandboxMeta,
        changedFiles: data.changedFiles ?? [],
        diffText: data.diff ?? "",
        pendingInterrupt: data.pendingInterrupt ?? null,
      });

      const resolvedPrState = data.prState ?? data.session.prState ?? null;
      if (
        resolvedPrState === "merged" &&
        !mergedToastShownRef.current.has(sessionId)
      ) {
        mergedToastShownRef.current.add(sessionId);
        latest.pushToast({
          kind: "info",
          position: "top-center",
          durationMs: 6000,
          text: data.session.prNumber
            ? `PR #${data.session.prNumber} 已合并，当前会话已完成并销毁沙箱，禁止继续修改。`
            : "该会话关联的 PR 已合并，当前会话已完成，禁止继续修改。",
        });
      }

      if (data.activeRun) {
        dirtyThreadsRef.current.add(sessionId);
        targetChat.messages = data.messages;
        transport.setReconnectRun(sessionId, data.activeRun);
        latest.setActiveRunId(data.activeRun.runId);
        latest.setPhaseBanner(
          "检测到后台任务仍在运行，正在重新连接 Trigger.dev 实时流..."
        );
        void targetChat.resumeStream({ body: { threadId: sessionId } });
      } else {
        transport.setReconnectRun(sessionId, null);
        if (options?.isFreshServerData) {
          dirtyThreadsRef.current.delete(sessionId);
        }
        targetChat.messages = data.messages;
      }
    },
    [getOrCreateChat, storeApi, transport]
  );

  /**
   * 位于首页 `/` 时清理当前激活会话状态（后台运行中的会话 `Chat` 实例继续运行，不被中断）。
   */
  const activateHomeRoute = useCallback(() => {
    if (pendingCreateNavigationRef.current) return;
    const store = storeApi.getState();
    if (!store.threadId) return;

    store.closePlanDocPreview(store.threadId);
    const leavingChat = chatPoolRef.current.get(store.threadId)?.chat;
    updateQueryCacheSnapshot(store.threadId, {
      ...(leavingChat ? { messages: [...leavingChat.messages] } : {}),
    });
    store.clearActiveSession();
  }, [storeApi, updateQueryCacheSnapshot]);

  const createSession = useCallback(
    async (repo: AuthorizedRepository, customBaseBranch?: string) => {
      const store = storeApi.getState();
      if (store.threadId) {
        const leavingChat = chatPoolRef.current.get(store.threadId)?.chat;
        updateQueryCacheSnapshot(store.threadId, {
          ...(leavingChat ? { messages: [...leavingChat.messages] } : {}),
        });
      }

      const threadId = crypto.randomUUID();
      const shortId =
        threadId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "task";
      const baseBranch = customBaseBranch?.trim() || repo.defaultBranch;
      const now = Date.now();

      const optimisticSession: SessionItem = {
        id: threadId,
        repoFullName: repo.fullName,
        baseBranch,
        workBranch: `codex/${shortId}`,
        sandboxId: null,
        taskPrompt: "新会话",
        status: "initializing",
        prUrl: null,
        prNumber: null,
        createdAt: now,
        updatedAt: now,
      };

      pendingCreateNavigationRef.current = threadId;
      setCreatingThreadId(threadId);
      dirtyThreadsRef.current.add(threadId);
      store.setNewSessionDialogOpen(false);
      getOrCreateChat(threadId).messages = [];
      store.activateNewSession(
        optimisticSession,
        `正在为 ${repo.fullName} 分配 E2B Firecracker 云端沙箱...`
      );
      updateQueryCacheSnapshot(threadId, {
        session: optimisticSession,
        messages: [],
        sandboxMeta: null,
        changedFiles: [],
        diff: "",
        pendingInterrupt: null,
        prState: null,
      });

      const controller = new AbortController();
      initControllersRef.current.set(threadId, controller);
      let didNavigateToConversation = false;

      try {
        const res = await fetch("/api/agent/sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: threadId,
            repoFullName: repo.fullName,
            baseBranch,
          }),
          signal: controller.signal,
        });

        if (!res.ok) {
          const payload = (await res.json().catch(() => ({}))) as {
            error?: string;
          };
          throw new Error(payload.error || `创建会话失败 (HTTP ${res.status})`);
        }

        const reader = res.body?.getReader();
        if (!reader) {
          throw new Error("服务端未返回初始化进度流");
        }

        const decoder = new TextDecoder();
        let buffer = "";

        const handleEvent = (ev: SessionStreamEvent) => {
          const latest = storeApi.getState();
          const isActive = latest.threadId === threadId;

          if (ev.type === "created" && ev.session) {
            latest.upsertLocalSession(ev.session);
            updateQueryCacheSnapshot(threadId, {
              session: ev.session,
              messages: [],
              sandboxMeta: null,
            });
            if (!didNavigateToConversation) {
              didNavigateToConversation = true;
              if (pendingCreateNavigationRef.current === threadId) {
                pendingCreateNavigationRef.current = null;
              }
              router.push(`/conversations/${encodeURIComponent(threadId)}`);
              setCreatingThreadId((prev) => (prev === threadId ? null : prev));
            }
            return;
          }

          if (ev.type === "status") {
            const nextStatus =
              ev.phase === "cloning" ? "cloning" : "initializing";
            latest.patchLocalSession(threadId, {
              status: nextStatus,
              ...(ev.sandboxId ? { sandboxId: ev.sandboxId } : {}),
              updatedAt: Date.now(),
            });
            if (isActive && ev.message) {
              latest.setSessionInitState(nextStatus, ev.message);
            }
            return;
          }

          if (ev.type === "ready" && ev.session) {
            latest.upsertLocalSession(ev.session);
            dirtyThreadsRef.current.delete(threadId);
            if (isActive) {
              if (ev.sandboxMeta) {
                latest.setSandboxMeta(ev.sandboxMeta);
              }
              latest.setSessionInitState(
                "ready",
                `E2B 沙箱已就绪（${ev.session.repoFullName} · ${ev.session.workBranch ?? ""}），可直接提问、使用 /plan 规划或改代码`
              );
            }
            updateQueryCacheSnapshot(threadId, {
              session: ev.session,
              sandboxMeta: ev.sandboxMeta ?? null,
            });
            return;
          }

          if (ev.type === "error") {
            const errMsg = ev.error || "初始化 E2B 云端沙箱失败";
            latest.patchLocalSession(threadId, {
              status: "failed",
              updatedAt: Date.now(),
            });
            if (isActive) {
              latest.setSessionInitState("error", errMsg);
            }
          }
        };

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              handleEvent(JSON.parse(trimmed) as SessionStreamEvent);
            } catch {
              // 忽略非 JSON 行
            }
          }
        }

        if (buffer.trim()) {
          try {
            handleEvent(JSON.parse(buffer.trim()) as SessionStreamEvent);
          } catch {
            // 忽略尾部残片
          }
        }
      } catch (err) {
        if (controller.signal.aborted) {
          return;
        }
        const msg =
          err instanceof Error ? err.message : "初始化 E2B 云端沙箱失败";
        const latest = storeApi.getState();
        latest.patchLocalSession(threadId, {
          status: "failed",
          updatedAt: Date.now(),
        });
        if (latest.threadId === threadId) {
          latest.setSessionInitState("error", msg);
        }
      } finally {
        if (pendingCreateNavigationRef.current === threadId) {
          pendingCreateNavigationRef.current = null;
        }
        setCreatingThreadId((prev) => (prev === threadId ? null : prev));
        initControllersRef.current.delete(threadId);
      }
    },
    [getOrCreateChat, router, storeApi, updateQueryCacheSnapshot]
  );

  const deleteSession = useCallback(
    async (sessionId: string) => {
      const store = storeApi.getState();
      if (store.deletingSessionIds[sessionId]) return;

      store.setDeletingSession(sessionId, true);

      const initController = initControllersRef.current.get(sessionId);
      if (initController) {
        initController.abort();
        initControllersRef.current.delete(sessionId);
      }

      disposeChatInstance(sessionId);
      await transport.waitForPendingDispatch(sessionId);
      transport.setReconnectRun(sessionId, null);

      try {
        const result = await deleteSessionAction(sessionId);
        if (!result.ok) {
          throw new Error(result.error || "删除会话失败");
        }

        queryClient.removeQueries({
          queryKey: conversationQueryKey(sessionId),
          exact: true,
        });
        lastWrittenSnapshotsRef.current.delete(sessionId);
        dirtyThreadsRef.current.delete(sessionId);
        mergedToastShownRef.current.delete(sessionId);

        const latest = storeApi.getState();
        latest.removeLocalSession(sessionId);

        if (latest.threadId === sessionId) {
          clearError();
          latest.clearActiveSession();
          router.replace("/");
        }
        latest.pushToast({
          kind: "success",
          text: "已删除会话并销毁对应的 E2B 云端沙箱。",
        });
      } catch (err) {
        storeApi.getState().pushToast({
          kind: "error",
          text: err instanceof Error ? err.message : "删除会话失败",
        });
      } finally {
        storeApi.getState().setDeletingSession(sessionId, false);
      }
    },
    [clearError, disposeChatInstance, queryClient, router, storeApi, transport]
  );

  const logoutAndReset = useCallback(async () => {
    disposeAllChatInstances();
    queryClient.clear();
    lastWrittenSnapshotsRef.current.clear();
    dirtyThreadsRef.current.clear();
    mergedToastShownRef.current.clear();
    clearError();
    setMessages([]);
    await storeApi.getState().logout();
    router.replace("/");
    router.refresh();
  }, [
    clearError,
    disposeAllChatInstances,
    queryClient,
    router,
    setMessages,
    storeApi,
  ]);

  const submitMessage = useCallback(
    async (rawText?: string) => {
      const store = storeApi.getState();
      const raw = (rawText ?? store.inputText).trim();
      if (!raw || runningRef.current) return;

      if (!store.threadId || !store.activeRepoFullName) {
        store.setNewSessionDialogOpen(true);
        store.setLocalHint("请先选择一个已授权的 GitHub 仓库并新建会话。");
        return;
      }

      if (
        store.sessionInitStatus === "initializing" ||
        store.sessionInitStatus === "cloning"
      ) {
        store.setLocalHint(
          "当前会话的 E2B 云端沙箱正在初始化中，请稍候几秒待沙箱就绪后再发送。"
        );
        return;
      }

      if (store.sessionInitStatus === "error") {
        store.setLocalHint(
          "当前会话沙箱初始化失败，请删除该会话后重新新建会话。"
        );
        return;
      }

      if (store.activePrState === "merged") {
        store.pushToast({
          kind: "info",
          position: "top-center",
          durationMs: 5000,
          text: store.activePrNumber
            ? `PR #${store.activePrNumber} 已合并，当前会话已完成，禁止继续修改。`
            : "该会话关联的 PR 已合并，当前会话已完成，禁止继续修改。",
        });
        return;
      }

      if (store.activePrState === "closed") {
        store.setClosedPrDialogOpen(true);
        return;
      }

      if (store.pendingInterrupt) {
        const hint =
          store.pendingInterrupt.kind === "clarification"
            ? "Agent 正在等待你回答上方的澄清问题，请先选择选项并提交。"
            : store.pendingInterrupt.kind === "plan_review"
              ? "implement.md 规划文档正在等待审阅，请先确认实施、提出修改意见或暂不实施。"
              : "当前存在等待审阅的云端代码改动，请先在右侧推送 PR、继续修改或暂不推送。";
        store.setLocalHint(hint);
        return;
      }

      const parsed = parseSlashCommand(raw);
      if (parsed.slashCommand && !parsed.content) {
        store.setLocalHint(
          `请在 /${parsed.slashCommand} 后输入具体的任务目标或需求描述。`
        );
        return;
      }

      clearError();
      store.prepareStreamTurn(parsed.slashCommand, parsed.content);

      await sendMessage(
        {
          text: parsed.content,
          metadata: {
            ...(parsed.slashCommand
              ? { slashCommand: parsed.slashCommand }
              : {}),
            model: store.activeModel,
          },
        },
        {
          body: {
            requestType: "stream",
            message: parsed.content,
            slashCommand: parsed.slashCommand,
            threadId: store.threadId,
            model: store.activeModel,
            repoUrl: `https://github.com/${store.activeRepoFullName}`,
            baseBranch: store.activeBaseBranch || undefined,
          },
        }
      );
    },
    [clearError, sendMessage, storeApi]
  );

  const resumePublishInterrupt = useCallback(
    async (action: PublishResumeAction) => {
      const store = storeApi.getState();
      if (!store.threadId || runningRef.current) return;
      if (action === "revise" && !store.reviseFeedback.trim()) return;

      const feedback = store.reviseFeedback.trim();
      const currentThreadId = store.threadId;
      const currentPrTitle = store.prTitle.trim() || undefined;
      const currentModel = store.activeModel;

      clearError();
      store.prepareResumeTurn(action);

      const displayText =
        action === "revise"
          ? feedback
          : action === "approve_pr"
            ? store.activePrNumber
              ? `已批准 Diff，正在推送新提交并更新 PR #${store.activePrNumber}...`
              : "已批准 Diff，正在推送分支并创建 Pull Request..."
            : "已选择暂不推送（继续保留云端沙箱）...";

      await sendMessage(
        {
          text: displayText,
          metadata: {
            turnMode: "agent",
            model: currentModel,
            isResumeAction: action !== "revise",
            resumeAction: action,
          },
        },
        {
          body: {
            requestType: "resume",
            threadId: currentThreadId,
            action,
            model: currentModel,
            prTitle: currentPrTitle,
            feedback: action === "revise" ? feedback : undefined,
            displayText,
          },
        }
      );
    },
    [clearError, sendMessage, storeApi]
  );

  const resumePlanReview = useCallback(
    async (action: PlanReviewResumeAction, feedback?: string) => {
      const store = storeApi.getState();
      if (!store.threadId || runningRef.current) return;
      const trimmedFeedback = feedback?.trim() ?? "";
      if (action === "revise_plan" && !trimmedFeedback) return;

      const currentThreadId = store.threadId;
      const currentModel = store.activeModel;

      clearError();
      store.prepareResumeTurn(action);

      const displayText =
        action === "approve_plan"
          ? "已审阅并确认 implement.md，开始按方案实施代码改动..."
          : action === "revise_plan"
            ? trimmedFeedback
            : "已选择仅保留 implement.md 文档，暂不实施代码改动。";

      await sendMessage(
        {
          text: displayText,
          metadata: {
            turnMode: action === "revise_plan" ? "plan" : "agent",
            model: currentModel,
            isResumeAction: action !== "revise_plan",
            resumeAction: action,
          },
        },
        {
          body: {
            requestType: "resume",
            threadId: currentThreadId,
            action,
            model: currentModel,
            feedback: action === "revise_plan" ? trimmedFeedback : undefined,
            displayText,
          },
        }
      );
    },
    [clearError, sendMessage, storeApi]
  );

  const resumeClarification = useCallback(
    async (answers: ClarificationAnswerItem[], note?: string) => {
      const store = storeApi.getState();
      if (!store.threadId || runningRef.current) return;
      const currentInterrupt = store.pendingInterrupt;
      if (!currentInterrupt || currentInterrupt.kind !== "clarification") {
        return;
      }

      const currentThreadId = store.threadId;
      const currentModel = store.activeModel;
      const displayText = formatClarificationUserDisplay(
        currentInterrupt,
        answers,
        note
      );

      clearError();
      store.prepareResumeTurn("answer_clarification");

      await sendMessage(
        {
          text: displayText,
          metadata: {
            turnMode: currentInterrupt.mode,
            model: currentModel,
            resumeAction: "answer_clarification",
          },
        },
        {
          body: {
            requestType: "resume",
            threadId: currentThreadId,
            action: "answer_clarification",
            model: currentModel,
            answers,
            note: note?.trim() || undefined,
            displayText,
          },
        }
      );
    },
    [clearError, sendMessage, storeApi]
  );

  const stopGeneration = useCallback(async () => {
    const store = storeApi.getState();
    const threadId = store.threadId;

    await stop();

    const pendingHandle = threadId
      ? await transport.waitForPendingDispatch(threadId)
      : null;
    const activeRunId =
      store.activeRunId ??
      pendingHandle?.runId ??
      (threadId ? transport.getActiveRunId(threadId) : null);

    if (threadId) {
      dirtyThreadsRef.current.add(threadId);
      transport.setReconnectRun(threadId, null);
    }

    if (activeRunId) {
      try {
        await cancelAgentRunAction({
          runId: activeRunId,
          threadId: threadId ?? undefined,
        });
      } catch {
        // 忽略网络异常，由服务端兜底清理
      }
    }

    store.handleStopCleanup();
    if (threadId) {
      const stoppedPatch: Partial<SessionItem> = {
        status: "stopped",
        activeRunId: null,
        updatedAt: Date.now(),
      };
      store.patchLocalSession(threadId, stoppedPatch);
      updateQueryCacheSnapshot(threadId, {
        sessionPatch: stoppedPatch,
        messages: [...activeChat.messages],
      });
    }
    void store.loadSessions();
  }, [activeChat, stop, storeApi, transport, updateQueryCacheSnapshot]);

  const reopenClosedPr = useCallback(async () => {
    const store = storeApi.getState();
    const threadId = store.threadId;
    if (!threadId || store.reopeningPr) return;

    store.setReopeningPr(true);
    store.setPhaseBanner(
      store.activePrNumber
        ? `正在重新打开 PR #${store.activePrNumber} 并分配新的 E2B 云端沙箱...`
        : "正在重新打开 PR 并分配新的 E2B 云端沙箱..."
    );

    try {
      const result = await reopenClosedPrAction(threadId);
      const latest = storeApi.getState();

      if (!result.ok) {
        if (result.code === "PR_MERGED") {
          dirtyThreadsRef.current.add(threadId);
          latest.setClosedPrDialogOpen(false);
          const mergedPatch: Partial<SessionItem> = {
            status: "pr_merged",
            prState: "merged",
            sandboxId: null,
          };
          latest.patchLocalSession(threadId, mergedPatch);
          if (latest.threadId === threadId) {
            latest.setSandboxMeta(null);
            latest.setActivePrInfo({
              prUrl: result.prUrl ?? latest.activePrUrl,
              prNumber: result.prNumber ?? latest.activePrNumber,
              prState: "merged",
            });
            latest.setPhaseBanner(
              result.error || "该 PR 已合并，当前会话已完成，禁止继续修改。"
            );
          }
          updateQueryCacheSnapshot(threadId, {
            sessionPatch: mergedPatch,
            sandboxMeta: null,
            prState: "merged",
          });
          latest.pushToast({
            kind: "info",
            position: "top-center",
            durationMs: 6000,
            text:
              result.error ||
              "该 PR 已合并，当前会话已完成并销毁沙箱，禁止继续修改。",
          });
          return;
        }
        throw new Error(result.error || "Reopen PR 失败");
      }

      latest.upsertLocalSession(result.session);
      if (latest.threadId === threadId) {
        latest.setSandboxMeta(result.sandboxMeta);
        latest.setActivePrInfo({
          prUrl: result.prUrl,
          prNumber: result.prNumber,
          prState: "open",
        });
        latest.setClosedPrDialogOpen(false);
        latest.setSessionInitState(
          "ready",
          `PR #${result.prNumber} 已重新打开，E2B 沙箱已就绪，可继续修改该 PR`
        );
      }
      updateQueryCacheSnapshot(threadId, {
        session: result.session,
        sandboxMeta: result.sandboxMeta,
        prState: "open",
      });

      latest.pushToast({
        kind: "success",
        position: "top-center",
        durationMs: 4500,
        text: `PR #${result.prNumber} 已重新打开，已重新分配 E2B 沙箱并检出工作分支。`,
      });
    } catch (err) {
      storeApi.getState().pushToast({
        kind: "error",
        position: "top-center",
        durationMs: 5000,
        text: err instanceof Error ? err.message : "Reopen PR 失败",
      });
    } finally {
      storeApi.getState().setReopeningPr(false);
    }
  }, [storeApi, updateQueryCacheSnapshot]);

  // 避免未使用的 resumeStream lint 警告（重连通过目标 Chat 实例直接调用）
  void resumeStream;

  return {
    messages,
    status,
    running,
    error,
    createSession,
    prefetchConversation,
    prepareSessionSwitch,
    isInitializingSession,
    isThreadStreaming,
    shouldBypassServerCache,
    waitForPendingDispatch,
    syncConversationSnapshot,
    activateHomeRoute,
    deleteSession,
    logoutAndReset,
    submitMessage,
    resumePublishInterrupt,
    resumePlanReview,
    resumeClarification,
    reopenClosedPr,
    stopGeneration,
  };
}
