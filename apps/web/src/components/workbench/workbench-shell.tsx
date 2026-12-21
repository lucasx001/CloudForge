"use client";

import React, { useCallback, useEffect, useMemo, useRef } from "react";
import { ClosedPrReopenDialog } from "@/components/workbench/closed-pr-reopen-dialog";
import { DeleteSessionDialog } from "@/components/workbench/delete-session-dialog";
import { NewSessionDialog } from "@/components/workbench/new-session-dialog";
import { ResizeHandle } from "@/components/workbench/resize-handle";
import { WorkbenchBanners } from "@/components/workbench/workbench-banners";
import { WorkbenchChatProvider } from "@/components/workbench/workbench-chat-context";
import { WorkbenchHeader } from "@/components/workbench/workbench-header";
import { WorkbenchSidebar } from "@/components/workbench/workbench-sidebar";
import { WorkbenchToaster } from "@/components/workbench/workbench-toaster";
import { useAuthBootstrap } from "@/hooks/use-auth-bootstrap";
import {
  type PlanReviewResumeAction,
  type PublishResumeAction,
  useWorkbenchChat,
} from "@/hooks/use-workbench-chat";
import type { SerializedMessageAttachment } from "@/lib/attachments/types";
import type { AuthorizedRepository } from "@/lib/github-app/client";
import type { ClarificationAnswerItem } from "@/lib/unified-agent/graph";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

const DEFAULT_SIDEBAR_WIDTH = 296;
const MIN_SIDEBAR_WIDTH = 230;
const MAX_SIDEBAR_WIDTH = 460;

const SIDEBAR_WIDTH_STORAGE_KEY = "cloudforge.sidebarWidth";
const SIDEBAR_COLLAPSED_STORAGE_KEY = "cloudforge.sidebarCollapsed";

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(Math.round(value), min), Math.max(min, max));
}

export interface WorkbenchShellProps {
  children: React.ReactNode;
}

/**
 * CloudForge 持久化工作台布局壳（由 App Router `(workbench)/layout.tsx` 挂载）：
 * - 在 `/` 与 `/conversations/[threadId]` 之间切换时始终保持挂载，侧边栏与顶栏零闪烁；
 * - 每个会话路由独立内嵌自身的对话时间线、输入栏、右侧代码 Diff 面板与规划预览抽屉，彼此状态严格隔离。
 */
export function WorkbenchShell({ children }: WorkbenchShellProps) {
  useAuthBootstrap();

  const storeApi = useWorkbenchStoreApi();
  const mainRef = useRef<HTMLElement | null>(null);
  const sidebarWidthRef = useRef(DEFAULT_SIDEBAR_WIDTH);

  const desktopSidebarCollapsed = useWorkbenchStore(
    (s) => s.desktopSidebarCollapsed
  );

  const applySidebarWidth = useCallback((rawWidth: number) => {
    const clamped = clamp(rawWidth, MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH);
    sidebarWidthRef.current = clamped;
    mainRef.current?.style.setProperty("--sidebar-width", `${clamped}px`);
    return clamped;
  }, []);

  // 客户端首次挂载时恢复用户上次拖拽的侧边栏宽度与折叠状态（SSR 安全，不产生 hydration mismatch）
  useEffect(() => {
    try {
      const savedSidebarWidth = Number.parseInt(
        window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY) ?? "",
        10
      );
      if (Number.isFinite(savedSidebarWidth)) {
        applySidebarWidth(savedSidebarWidth);
      }

      if (window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === "1") {
        storeApi.getState().setDesktopSidebarCollapsed(true);
      }
    } catch {
      // 忽略隐私模式 localStorage 异常
    }
  }, [applySidebarWidth, storeApi]);

  const getSidebarWidth = useCallback(() => sidebarWidthRef.current, []);
  const handleSidebarResize = useCallback(
    (nextWidth: number) => {
      applySidebarWidth(nextWidth);
    },
    [applySidebarWidth]
  );
  const handleSidebarResizeEnd = useCallback(
    (finalWidth: number) => {
      const clamped = applySidebarWidth(finalWidth);
      try {
        window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clamped));
      } catch {
        // ignore
      }
    },
    [applySidebarWidth]
  );
  const handleSidebarWidthReset = useCallback(() => {
    const clamped = applySidebarWidth(DEFAULT_SIDEBAR_WIDTH);
    try {
      window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clamped));
    } catch {
      // ignore
    }
  }, [applySidebarWidth]);

  const {
    activeBindThreadId,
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
  } = useWorkbenchChat();

  const handleCreateSession = useCallback(
    (repo: AuthorizedRepository, baseBranch?: string) => {
      void createSession(repo, baseBranch);
    },
    [createSession]
  );

  const handleRequestDeleteSession = useCallback(
    (sessionId: string) => {
      const store = storeApi.getState();
      if (store.deletingSessionIds[sessionId]) return;
      store.setDeleteConfirmSessionId(sessionId);
    },
    [storeApi]
  );

  const handleConfirmDeleteSession = useCallback(
    async (sessionId: string) => {
      await deleteSession(sessionId);
    },
    [deleteSession]
  );

  const handleLogout = useCallback(() => {
    void logoutAndReset();
  }, [logoutAndReset]);

  const handleSubmit = useCallback(
    (rawText?: string, attachments?: SerializedMessageAttachment[]) => {
      return submitMessage(rawText, attachments);
    },
    [submitMessage]
  );

  const handleResumePublish = useCallback(
    (action: PublishResumeAction) => {
      void resumePublishInterrupt(action);
    },
    [resumePublishInterrupt]
  );

  const handleResumePlanReview = useCallback(
    (action: PlanReviewResumeAction, feedback?: string) => {
      void resumePlanReview(action, feedback);
    },
    [resumePlanReview]
  );

  const handleResumeClarification = useCallback(
    (answers: ClarificationAnswerItem[], note?: string) => {
      void resumeClarification(answers, note);
    },
    [resumeClarification]
  );

  const handleReopenPr = useCallback(() => {
    void reopenClosedPr();
  }, [reopenClosedPr]);

  const handleStop = useCallback(() => {
    void stopGeneration();
  }, [stopGeneration]);

  const chatContextValue = useMemo(
    () => ({
      messages,
      status,
      running,
      error,
      isInitializingSession,
      isThreadStreaming,
      shouldBypassServerCache,
      waitForPendingDispatch,
      syncConversationSnapshot,
      activateHomeRoute,
      onSubmit: handleSubmit,
      onStop: handleStop,
      onQuickSubmit: handleSubmit,
      onDeleteSession: handleRequestDeleteSession,
      onResumePublish: handleResumePublish,
      onResumeClarification: handleResumeClarification,
      onResumePlanReview: handleResumePlanReview,
    }),
    [
      activateHomeRoute,
      error,
      handleRequestDeleteSession,
      handleResumeClarification,
      handleResumePlanReview,
      handleResumePublish,
      handleStop,
      handleSubmit,
      isInitializingSession,
      isThreadStreaming,
      messages,
      running,
      shouldBypassServerCache,
      status,
      syncConversationSnapshot,
      waitForPendingDispatch,
    ]
  );

  return (
    <WorkbenchChatProvider value={chatContextValue}>
      <main
        ref={mainRef}
        className="flex h-screen w-screen overflow-hidden bg-background text-foreground"
      >
        <WorkbenchSidebar
          activeBindThreadId={activeBindThreadId}
          running={running}
          hasError={Boolean(error)}
          onPrefetchSession={prefetchConversation}
          onPrepareSessionSwitch={prepareSessionSwitch}
          onDeleteSession={handleRequestDeleteSession}
          onLogout={handleLogout}
        />

        {!desktopSidebarCollapsed ? (
          <ResizeHandle
            direction="right"
            label="拖拽调整左侧边栏宽度"
            getCurrentWidth={getSidebarWidth}
            onResize={handleSidebarResize}
            onResizeEnd={handleSidebarResizeEnd}
            onReset={handleSidebarWidthReset}
          />
        ) : null}

        <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <WorkbenchHeader
            activeBindThreadId={activeBindThreadId}
            running={running}
            hasError={Boolean(error)}
          />
          <WorkbenchBanners />
          {children}
        </div>

        <NewSessionDialog onCreateSession={handleCreateSession} />
        <ClosedPrReopenDialog onReopenPr={handleReopenPr} />
        <DeleteSessionDialog onConfirmDelete={handleConfirmDeleteSession} />
        <WorkbenchToaster />
      </main>
    </WorkbenchChatProvider>
  );
}
