"use client";

import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, MessageSquareOff, RotateCcw } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import React, { useEffect, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import ConversationLoading from "@/app/(workbench)/conversations/[threadId]/loading";
import { Button } from "@/components/ui/button";
import { ConversationTimeline } from "@/components/workbench/conversation-timeline";
import { HomeRouteView } from "@/components/workbench/home-route-view";
import { useWorkbenchChatContext } from "@/components/workbench/workbench-chat-context";
import {
  ConversationFetchError,
  conversationQueryKey,
  fetchConversationDetail,
  shouldRetryConversationQuery,
} from "@/lib/workbench/conversation-query";
import { useWorkbenchStore } from "@/stores/workbench-store-provider";

const CONVERSATION_STALE_TIME_MS = 30_000;

/**
 * `/conversations/[threadId]` 客户端会话视图：
 * - 与多会话 `Chat` 实例池协同：后台正在流式输出的会话切回即 0ms 呈现最新逐字进度，无需重连或重放；
 * - 已稳定会话借助 TanStack Query（`staleTime: 30_000` + `refetchOnMount: true`）实现 0ms 切回且避免悬停预取后重复发请求；
 * - 脏会话或超期会话先 0ms 展示缓存再静默 SWR 刷新。
 */
export function ConversationRouteView() {
  const params = useParams<{ threadId?: string }>();
  const threadId = useMemo(
    () =>
      typeof params?.threadId === "string" && params.threadId
        ? decodeURIComponent(params.threadId)
        : "",
    [params?.threadId]
  );

  const {
    messages,
    running,
    error: chatError,
    isInitializingSession,
    isThreadStreaming,
    shouldBypassServerCache,
    waitForPendingDispatch,
    syncConversationSnapshot,
    onQuickSubmit,
    onDeleteSession,
    onResumeClarification,
    onResumePlanReview,
  } = useWorkbenchChatContext();

  const { authLoaded, hasUser, activeThreadId, sidebarSession } =
    useWorkbenchStore(
      useShallow((s) => ({
        authLoaded: s.authLoaded,
        hasUser: Boolean(s.authState?.user),
        activeThreadId: s.threadId,
        sidebarSession: s.sessions.find((item) => item.id === threadId) ?? null,
      }))
    );

  const isLocallyInitializing = threadId
    ? isInitializingSession(threadId)
    : false;
  const isStreamingThisThread =
    Boolean(threadId) &&
    ((running && activeThreadId === threadId) || isThreadStreaming(threadId));
  const needsImmediateRevalidate = threadId
    ? shouldBypassServerCache(threadId)
    : false;

  const {
    data,
    error: queryError,
    isLoading,
    isFetching,
    dataUpdatedAt,
    refetch,
  } = useQuery({
    queryKey: conversationQueryKey(threadId),
    queryFn: async ({ signal }) => {
      await waitForPendingDispatch(threadId);
      const fresh = shouldBypassServerCache(threadId);
      return fetchConversationDetail(threadId, { signal, fresh });
    },
    enabled: Boolean(
      threadId && hasUser && !isLocallyInitializing && !isStreamingThisThread
    ),
    // 30s 内切回/悬停预取后点入不发重复请求；若会话有后台运行或曾中断则强制立即 SWR 校验
    staleTime: needsImmediateRevalidate ? 0 : CONVERSATION_STALE_TIME_MS,
    refetchOnMount: true,
    retry: shouldRetryConversationQuery,
  });

  // 同步缓存命中数据及后台刷新后的最新快照到 Zustand + 目标 Chat 实例
  useEffect(() => {
    if (!data || data.session.id !== threadId) return;
    syncConversationSnapshot(data, { isFreshServerData: !isFetching });
  }, [data, dataUpdatedAt, isFetching, syncConversationSnapshot, threadId]);

  // 同步浏览器标签标题
  useEffect(() => {
    const targetSession = data?.session ?? sidebarSession;
    if (!targetSession) return;
    const label =
      targetSession.taskPrompt && targetSession.taskPrompt !== "新会话"
        ? targetSession.taskPrompt.slice(0, 48)
        : targetSession.repoFullName;
    document.title = `${label} · CloudForge`;
  }, [data?.session, sidebarSession]);

  if (authLoaded && !hasUser) {
    return <HomeRouteView />;
  }

  if (!threadId) {
    return <HomeRouteView />;
  }

  if (!data && !isStreamingThisThread && queryError) {
    const isNotFoundOrForbidden =
      queryError instanceof ConversationFetchError &&
      (queryError.status === 404 || queryError.status === 403);

    if (isNotFoundOrForbidden) {
      return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-4 py-16 text-center">
          <div className="flex size-12 items-center justify-center rounded-xl bg-secondary/70 text-muted-foreground">
            <MessageSquareOff className="size-5" />
          </div>
          <h2 className="mt-4 text-base font-semibold tracking-tight text-foreground">
            未找到该会话或无权访问
          </h2>
          <p className="mt-1.5 max-w-sm text-sm leading-relaxed text-muted-foreground">
            该会话可能已被删除，或不属于当前登录的 GitHub 账号。
          </p>
          <Button asChild variant="outline" size="sm" className="mt-5 gap-1.5">
            <Link href="/">
              <ArrowLeft className="size-3.5" />
              返回工作区首页
            </Link>
          </Button>
        </div>
      );
    }

    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-4 py-16 text-center">
        <div className="flex size-12 items-center justify-center rounded-xl bg-destructive/10 text-destructive">
          <AlertTriangle className="size-5" />
        </div>
        <h2 className="mt-4 text-base font-semibold tracking-tight text-foreground">
          加载会话内容失败
        </h2>
        <p className="mt-1.5 max-w-md text-sm leading-relaxed text-muted-foreground">
          {queryError instanceof Error
            ? queryError.message
            : "网络异常或数据库连接超时，请重试。"}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void refetch()}
          className="mt-5 gap-1.5"
        >
          <RotateCcw className="size-3.5" />
          重新加载
        </Button>
      </div>
    );
  }

  // 正在流式运行的会话直接走活 Chat 实例渲染，不显示骨架屏；仅首次冷加载展示骨架屏
  if (!data && !isStreamingThisThread && isLoading && !isLocallyInitializing) {
    return <ConversationLoading />;
  }

  // `useChat({ chat: activeChat })` 已按 routeThreadId 同步绑定对应 Chat 实例，
  // 优先展示活 Chat 实例的实时 messages，未填充时兜底展示 QueryCache 的 messages
  const displayMessages =
    messages.length > 0 || isStreamingThisThread
      ? messages
      : (data?.messages ?? []);

  const isHydratedForRoute = activeThreadId === threadId;
  const overridePendingInterrupt = isHydratedForRoute
    ? undefined
    : (data?.pendingInterrupt ?? null);
  const overrideSessionContext =
    !isHydratedForRoute && data
      ? {
          threadId: data.session.id,
          repoFullName: data.session.repoFullName,
          sandboxMeta: data.sandboxMeta,
          status: data.session.status,
        }
      : undefined;

  return (
    <ConversationTimeline
      messages={displayMessages}
      running={running}
      error={chatError}
      overridePendingInterrupt={overridePendingInterrupt}
      overrideSessionContext={overrideSessionContext}
      onQuickSubmit={onQuickSubmit}
      onDeleteSession={onDeleteSession}
      onResumeClarification={onResumeClarification}
      onResumePlanReview={onResumePlanReview}
    />
  );
}
