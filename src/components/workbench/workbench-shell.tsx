"use client";

import dynamic from "next/dynamic";
import React, { useCallback } from "react";
import { ConversationTimeline } from "@/components/workbench/conversation-timeline";
import { NewSessionDialog } from "@/components/workbench/new-session-dialog";
import { PromptComposer } from "@/components/workbench/prompt-composer";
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
import { cn } from "@/lib/utils";
import { useWorkbenchStore } from "@/stores/workbench-store-provider";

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

  const diffPanelOpen = useWorkbenchStore((s) => s.diffPanelOpen);
  const hasPreviewPlanDoc = useWorkbenchStore((s) => Boolean(s.previewPlanDoc));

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

  const handleStop = useCallback(() => {
    void stopGeneration();
  }, [stopGeneration]);

  return (
    <main className="flex h-screen w-screen overflow-hidden bg-background text-foreground">
      <WorkbenchSidebar
        onSelectSession={handleSelectSession}
        onDeleteSession={handleDeleteSession}
      />

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <WorkbenchHeader />
        <WorkbenchBanners />
        <WorkbenchStatusBar running={running} onStop={handleStop} />

        <div
          className={cn(
            "grid min-h-0 flex-1",
            diffPanelOpen
              ? "grid-cols-1 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)]"
              : "grid-cols-1"
          )}
        >
          <section className="flex min-h-0 flex-col overflow-hidden">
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

          <ReviewDiffPanel running={running} onResume={handleResumePublish} />
        </div>
      </div>

      <NewSessionDialog onCreateSession={handleCreateSession} />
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
