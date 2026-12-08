"use client";

import dynamic from "next/dynamic";
import React, { useCallback, useEffect, useRef } from "react";
import { ClosedPrReopenDialog } from "@/components/workbench/closed-pr-reopen-dialog";
import { ConversationTimeline } from "@/components/workbench/conversation-timeline";
import { NewSessionDialog } from "@/components/workbench/new-session-dialog";
import { PromptComposer } from "@/components/workbench/prompt-composer";
import { ResizeHandle } from "@/components/workbench/resize-handle";
import { ReviewDiffPanel } from "@/components/workbench/review-diff-panel";
import { WorkbenchBanners } from "@/components/workbench/workbench-banners";
import { WorkbenchHeader } from "@/components/workbench/workbench-header";
import { WorkbenchSidebar } from "@/components/workbench/workbench-sidebar";
import { WorkbenchStatusBar } from "@/components/workbench/workbench-status-bar";
import { WorkbenchToaster } from "@/components/workbench/workbench-toaster";
import { useAuthBootstrap } from "@/hooks/use-auth-bootstrap";
import {
  type PlanReviewResumeAction,
  type PublishResumeAction,
  useWorkbenchChat,
} from "@/hooks/use-workbench-chat";
import type { AuthorizedRepository } from "@/lib/github-app/client";
import type { ClarificationAnswerItem } from "@/lib/unified-agent/graph";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

const DEFAULT_SIDEBAR_WIDTH = 296;
const MIN_SIDEBAR_WIDTH = 230;
const MAX_SIDEBAR_WIDTH = 460;

const DEFAULT_DIFF_PANEL_WIDTH = 560;
const MIN_DIFF_PANEL_WIDTH = 340;
const MIN_CONVERSATION_WIDTH = 320;

const SIDEBAR_WIDTH_STORAGE_KEY = "cloudforge.sidebarWidth";
const SIDEBAR_COLLAPSED_STORAGE_KEY = "cloudforge.sidebarCollapsed";
const DIFF_WIDTH_STORAGE_KEY = "cloudforge.diffPanelWidth";

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(Math.round(value), min), Math.max(min, max));
}

const PlanDocPreviewSheet = dynamic(
  () =>
    import("@/components/workbench/plan-doc-preview-sheet").then(
      (m) => m.PlanDocPreviewSheet
    ),
  { ssr: false }
);

/**
 * CloudForge 自主云端编码 Agent 工作台布局：
 * - 左侧固定侧边栏：新建会话（先选 GitHub 授权仓库 → 立即初始化 E2B 沙箱）、会话列表（支持切换与删除并销毁沙箱）、底部 GitHub 账号与授权管理。
 * - 右侧会话主区域：顶部会话元信息栏、流式对话时间线（含澄清问答卡片与 implement.md 审阅卡片）、统一输入栏（支持内置 /plan 命令），以及按需展开的 Diff 审阅抽屉。
 */
export function WorkbenchShell() {
  useAuthBootstrap();

  const storeApi = useWorkbenchStoreApi();
  const mainRef = useRef<HTMLElement | null>(null);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const sidebarWidthRef = useRef(DEFAULT_SIDEBAR_WIDTH);
  const diffPanelWidthRef = useRef(DEFAULT_DIFF_PANEL_WIDTH);

  const diffPanelOpen = useWorkbenchStore((s) => s.diffPanelOpen);
  const desktopSidebarCollapsed = useWorkbenchStore(
    (s) => s.desktopSidebarCollapsed
  );
  const hasPreviewPlanDoc = useWorkbenchStore((s) => Boolean(s.previewPlanDoc));

  const applySidebarWidth = useCallback((rawWidth: number) => {
    const clamped = clamp(rawWidth, MIN_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH);
    sidebarWidthRef.current = clamped;
    mainRef.current?.style.setProperty("--sidebar-width", `${clamped}px`);
    return clamped;
  }, []);

  const applyDiffPanelWidth = useCallback((rawWidth: number) => {
    const containerWidth = splitContainerRef.current?.clientWidth ?? 1200;
    const maxAllowed = Math.max(
      MIN_DIFF_PANEL_WIDTH,
      Math.min(containerWidth - MIN_CONVERSATION_WIDTH, Math.floor(containerWidth * 0.72))
    );
    const clamped = clamp(rawWidth, MIN_DIFF_PANEL_WIDTH, maxAllowed);
    diffPanelWidthRef.current = clamped;
    mainRef.current?.style.setProperty("--diff-panel-width", `${clamped}px`);
    return clamped;
  }, []);

  // 客户端首次挂载时恢复用户上次拖拽的面板宽度与侧边栏折叠状态（SSR 安全，不产生 hydration mismatch）
  useEffect(() => {
    try {
      const savedSidebarWidth = Number.parseInt(
        window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY) ?? "",
        10
      );
      if (Number.isFinite(savedSidebarWidth)) {
        applySidebarWidth(savedSidebarWidth);
      }

      const savedDiffWidth = Number.parseInt(
        window.localStorage.getItem(DIFF_WIDTH_STORAGE_KEY) ?? "",
        10
      );
      if (Number.isFinite(savedDiffWidth)) {
        applyDiffPanelWidth(savedDiffWidth);
      }

      if (window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === "1") {
        storeApi.getState().setDesktopSidebarCollapsed(true);
      }
    } catch {
      // 忽略隐私模式 localStorage 异常
    }
  }, [applyDiffPanelWidth, applySidebarWidth, storeApi]);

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

  const {
    messages,
    status,
    running,
    error,
    createSession,
    selectSession,
    deleteSession,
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

  const handleSelectSession = useCallback(
    (sessionId: string) => {
      void selectSession(sessionId);
    },
    [selectSession]
  );

  const handleDeleteSession = useCallback(
    (sessionId: string) => {
      void deleteSession(sessionId);
    },
    [deleteSession]
  );

  const handleSubmit = useCallback(
    (rawText?: string) => {
      void submitMessage(rawText);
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

  return (
    <main
      ref={mainRef}
      className="flex h-screen w-screen overflow-hidden bg-background text-foreground"
    >
      <WorkbenchSidebar
        running={running}
        hasError={Boolean(error)}
        onSelectSession={handleSelectSession}
        onDeleteSession={handleDeleteSession}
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
        <WorkbenchHeader running={running} hasError={Boolean(error)} />
        <WorkbenchBanners />
        <WorkbenchStatusBar
          running={running}
          hasError={Boolean(error)}
          onStop={handleStop}
        />

        <div
          ref={splitContainerRef}
          className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row"
        >
          <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            <ConversationTimeline
              messages={messages}
              running={running}
              error={error}
              onQuickSubmit={handleSubmit}
              onDeleteSession={handleDeleteSession}
              onResumeClarification={handleResumeClarification}
              onResumePlanReview={handleResumePlanReview}
            />
            <PromptComposer
              status={status}
              running={running}
              onSubmit={handleSubmit}
              onStop={handleStop}
            />
          </section>

          {diffPanelOpen ? (
            <ResizeHandle
              direction="left"
              label="拖拽调整右侧 Diff 面板宽度"
              getCurrentWidth={getDiffPanelWidth}
              onResize={handleDiffResize}
              onResizeEnd={handleDiffResizeEnd}
              onReset={handleDiffWidthReset}
            />
          ) : null}

          <ReviewDiffPanel running={running} onResume={handleResumePublish} />
        </div>
      </div>

      <NewSessionDialog onCreateSession={handleCreateSession} />
      <ClosedPrReopenDialog onReopenPr={handleReopenPr} />
      {hasPreviewPlanDoc ? (
        <PlanDocPreviewSheet
          running={running}
          onResumePlanReview={handleResumePlanReview}
        />
      ) : null}
      <WorkbenchToaster />
    </main>
  );
}
