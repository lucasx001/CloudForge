"use client";

import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, MessageSquareOff, RotateCcw } from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useParams } from "next/navigation";
import React, { useCallback, useEffect, useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import ConversationLoading from "@/app/(workbench)/conversations/[threadId]/loading";
import { Button } from "@/components/ui/button";
import { ConversationTimeline } from "@/components/workbench/conversation-timeline";
import { HomeRouteView } from "@/components/workbench/home-route-view";
import { PromptComposer } from "@/components/workbench/prompt-composer";
import { ResizeHandle } from "@/components/workbench/resize-handle";
import { ReviewDiffPanel } from "@/components/workbench/review-diff-panel";
import { useWorkbenchChatContext } from "@/components/workbench/workbench-chat-context";
import {
  ConversationFetchError,
  conversationQueryKey,
  fetchConversationDetail,
  shouldRetryConversationQuery,
} from "@/lib/workbench/conversation-query";
import { useWorkbenchStore } from "@/stores/workbench-store-provider";

const CONVERSATION_STALE_TIME_MS = 30_000;
const DEFAULT_DIFF_PANEL_WIDTH = 560;
const MIN_DIFF_PANEL_WIDTH = 340;
const MIN_CONVERSATION_WIDTH = 320;
const DIFF_WIDTH_STORAGE_KEY = "cloudforge.diffPanelWidth";

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(Math.round(value), min), Math.max(min, max));
}

const PlanDocPreviewSheet = dynamic(
  () =>
    import("@/components/workbench/plan-doc-preview-sheet").then(
      (m) => m.PlanDocPreviewSheet
    ),
  {
    ssr: false,
    loading: () => (
      <section className="flex min-h-0 w-full flex-1 flex-col bg-sidebar/50 dark:bg-sidebar/25 lg:w-[var(--diff-panel-width,560px)] lg:flex-none lg:shrink-0">
        <div className="flex flex-1 flex-col gap-3 p-4">
          <div className="h-5 w-44 animate-pulse rounded bg-secondary/60" />
          <div className="h-32 w-full animate-pulse rounded-lg bg-secondary/40" />
        </div>
      </section>
    ),
  }
);

/**
 * `/conversations/[threadId]` 客户端会话视图：
 * - 与多会话 `Chat` 实例池协同：后台正在流式输出的会话切回即 0ms 呈现最新逐字进度，无需重连或重放；
 * - 每个会话内嵌独立的 `<ReviewDiffPanel key={threadId}>` 与 `<PlanDocPreviewSheet key={threadId}>`，
 *   开关状态与 Diff 视图按 `threadId` 完全隔离，跨会话互不干扰；
 * - 已稳定会话借助 TanStack Query（`staleTime: 30_000` + `refetchOnMount: true`）实现 0ms 切回。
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

  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const diffPanelWidthRef = useRef(DEFAULT_DIFF_PANEL_WIDTH);

  const {
    messages,
    status,
    running,
    error: chatError,
    isInitializingSession,
    isThreadStreaming,
    shouldBypassServerCache,
    waitForPendingDispatch,
    syncConversationSnapshot,
    onSubmit,
    onStop,
    onQuickSubmit,
    onDeleteSession,
    onResumePublish,
    onResumeClarification,
    onResumePlanReview,
  } = useWorkbenchChatContext();

  const {
    authLoaded,
    hasUser,
    activeThreadId,
    sidebarSession,
    diffPanelOpen,
    hasPreviewPlanDoc,
  } = useWorkbenchStore(
    useShallow((s) => ({
      authLoaded: s.authLoaded,
      hasUser: Boolean(s.authState?.user),
      activeThreadId: s.threadId,
      sidebarSession: s.sessions.find((item) => item.id === threadId) ?? null,
      diffPanelOpen: Boolean(threadId && s.diffPanelOpenByThread[threadId]),
      hasPreviewPlanDoc: Boolean(
        threadId && s.previewPlanDocByThread[threadId]
      ),
    }))
  );

  const rightPanelOpen = diffPanelOpen || hasPreviewPlanDoc;

  const applyDiffPanelWidth = useCallback((rawWidth: number) => {
    const containerWidth = splitContainerRef.current?.clientWidth ?? 1200;
    const maxAllowed = Math.max(
      MIN_DIFF_PANEL_WIDTH,
      Math.min(
        containerWidth - MIN_CONVERSATION_WIDTH,
        Math.floor(containerWidth * 0.72)
      )
    );
    const clamped = clamp(rawWidth, MIN_DIFF_PANEL_WIDTH, maxAllowed);
    diffPanelWidthRef.current = clamped;
    splitContainerRef.current?.style.setProperty(
      "--diff-panel-width",
      `${clamped}px`
    );
    return clamped;
  }, []);

  useEffect(() => {
    try {
      const savedDiffWidth = Number.parseInt(
        window.localStorage.getItem(DIFF_WIDTH_STORAGE_KEY) ?? "",
        10
      );
      if (Number.isFinite(savedDiffWidth)) {
        applyDiffPanelWidth(savedDiffWidth);
      }
    } catch {
      // 忽略隐私模式 localStorage 异常
    }
  }, [applyDiffPanelWidth]);

  const getDiffPanelWidth = useCallback(() => diffPanelWidthRef.current, []);
  const handleDiffResize = useCallback(
    (nextWidth: number) => {
      applyDiffPanelWidth(nextWidth);
    },
    [applyDiffPanelWidth]
  );
  const handleDiffResizeEnd = useCallback(
    (finalWidth: number) => {
      const clamped = applyDiffPanelWidth(finalWidth);
      try {
        window.localStorage.setItem(DIFF_WIDTH_STORAGE_KEY, String(clamped));
      } catch {
        // ignore
      }
    },
    [applyDiffPanelWidth]
  );
  const handleDiffWidthReset = useCallback(() => {
    const clamped = applyDiffPanelWidth(DEFAULT_DIFF_PANEL_WIDTH);
    try {
      window.localStorage.setItem(DIFF_WIDTH_STORAGE_KEY, String(clamped));
    } catch {
      // ignore
    }
  }, [applyDiffPanelWidth]);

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

  let timelineSlot: React.ReactNode;

  if (!data && !isStreamingThisThread && queryError) {
    const isNotFoundOrForbidden =
      queryError instanceof ConversationFetchError &&
      (queryError.status === 404 || queryError.status === 403);

    timelineSlot = isNotFoundOrForbidden ? (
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
    ) : (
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
  } else if (
    !data &&
    !isStreamingThisThread &&
    isLoading &&
    !isLocallyInitializing
  ) {
    // 正在流式运行的会话直接走活 Chat 实例渲染，不显示骨架屏；仅首次冷加载展示骨架屏
    timelineSlot = <ConversationLoading />;
  } else {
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

    timelineSlot = (
      <ConversationTimeline
        messages={displayMessages}
        running={running}
        error={chatError}
        diffPanelOpen={rightPanelOpen}
        overridePendingInterrupt={overridePendingInterrupt}
        overrideSessionContext={overrideSessionContext}
        onQuickSubmit={onQuickSubmit}
        onDeleteSession={onDeleteSession}
        onResumeClarification={onResumeClarification}
        onResumePlanReview={onResumePlanReview}
      />
    );
  }

  return (
    <div
      ref={splitContainerRef}
      className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row"
    >
      <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {timelineSlot}
        <PromptComposer
          status={status}
          running={running}
          diffPanelOpen={rightPanelOpen}
          onSubmit={onSubmit}
          onStop={onStop}
        />
      </section>

      {rightPanelOpen ? (
        <ResizeHandle
          direction="left"
          label={
            hasPreviewPlanDoc
              ? "拖拽调整右侧规划文档面板宽度"
              : "拖拽调整右侧 Diff 面板宽度"
          }
          getCurrentWidth={getDiffPanelWidth}
          onResize={handleDiffResize}
          onResizeEnd={handleDiffResizeEnd}
          onReset={handleDiffWidthReset}
        />
      ) : null}

      {hasPreviewPlanDoc ? (
        <PlanDocPreviewSheet
          key={`plan-sheet-${threadId}`}
          threadId={threadId}
          running={running}
          onResumePlanReview={onResumePlanReview}
        />
      ) : (
        <ReviewDiffPanel
          key={threadId}
          threadId={threadId}
          running={running}
          fallbackChangedFiles={data?.changedFiles}
          fallbackDiffText={data?.diff}
          fallbackPendingInterrupt={data?.pendingInterrupt}
          onResume={onResumePublish}
        />
      )}
    </div>
  );
}
