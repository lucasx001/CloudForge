"use client";

import dynamic from "next/dynamic";
import React, { useCallback } from "react";
import { X } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
} from "@/components/ai-elements/conversation";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ClarificationCard } from "@/components/workbench/clarification-card";
import { PlanReviewCard } from "@/components/workbench/plan-review-card";
import { WorkspaceEmptyState } from "@/components/workbench/workspace-empty-state";
import type { PlanReviewResumeAction } from "@/hooks/use-workbench-chat";
import type { CloudForgeUIMessage, PlanDocCardData } from "@/lib/chat/types";
import type { ClarificationAnswerItem } from "@/lib/unified-agent/graph";
import { QUICK_EXAMPLES } from "@/lib/workbench/commands";
import { formatChatError } from "@/lib/workbench/errors";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

const loadTimelineRowModule = () => import("@/components/TimelineRow");

// 按需懒加载包含 Streamdown / Shiki / Mermaid 的消息渲染组件（bundle-dynamic-imports）
const TimelineRow = dynamic(
  () => loadTimelineRowModule().then((m) => m.TimelineRow),
  { ssr: false }
);

let didPreloadTimeline = false;

/** 在用户聚焦输入框或准备发送前预加载 TimelineRow 代码分片（bundle-preload） */
export function preloadTimelineRow(): void {
  if (didPreloadTimeline) return;
  didPreloadTimeline = true;
  void loadTimelineRowModule();
}

export interface ConversationTimelineProps {
  messages: CloudForgeUIMessage[];
  running: boolean;
  error: Error | undefined;
  onQuickSubmit: (prompt: string) => void;
  onDeleteSession: (sessionId: string) => void;
  onResumeClarification: (
    answers: ClarificationAnswerItem[],
    note?: string
  ) => void;
  onResumePlanReview: (
    action: PlanReviewResumeAction,
    feedback?: string
  ) => void;
}

export const ConversationTimeline = React.memo(function ConversationTimeline({
  messages,
  running,
  error,
  onQuickSubmit,
  onDeleteSession,
  onResumeClarification,
  onResumePlanReview,
}: ConversationTimelineProps) {
  const storeApi = useWorkbenchStoreApi();
  const {
    localHint,
    authLoaded,
    isConfigured,
    userLogin,
    installUrl,
    authorizedRepoCount,
    loadingRepos,
    activeThreadId,
    activeRepoFullName,
    sandboxMeta,
    sessionInitStatus,
    sessionInitMessage,
    loadingSessionDetail,
    diffPanelOpen,
    pendingInterrupt,
  } = useWorkbenchStore(
    useShallow((s) => ({
      localHint: s.localHint,
      authLoaded: s.authLoaded,
      isConfigured: Boolean(s.authState?.configured),
      userLogin: s.authState?.user?.login ?? null,
      installUrl: s.authState?.installUrl ?? null,
      authorizedRepoCount: s.authorizedRepos.length,
      loadingRepos: s.loadingRepos,
      activeThreadId: s.threadId,
      activeRepoFullName: s.activeRepoFullName,
      sandboxMeta: s.sandboxMeta,
      sessionInitStatus: s.sessionInitStatus,
      sessionInitMessage: s.sessionInitMessage,
      loadingSessionDetail: s.loadingSessionDetail,
      diffPanelOpen: s.diffPanelOpen,
      pendingInterrupt: s.pendingInterrupt,
    }))
  );

  const handleDismissHint = useCallback(() => {
    storeApi.getState().setLocalHint(null);
  }, [storeApi]);

  const handleOpenNewSession = useCallback(() => {
    storeApi.getState().setNewSessionDialogOpen(true);
  }, [storeApi]);

  const handleRefreshRepos = useCallback(() => {
    void storeApi.getState().loadAuthorizedRepos();
  }, [storeApi]);

  const handleToggleSetupGuide = useCallback(() => {
    storeApi.getState().toggleSetupGuide();
  }, [storeApi]);

  const handleDeleteActiveSession = useCallback(() => {
    const tid = storeApi.getState().threadId;
    if (tid) {
      onDeleteSession(tid);
    }
  }, [onDeleteSession, storeApi]);

  const handleSelectExample = useCallback(
    (prompt: string) => {
      preloadTimelineRow();
      onQuickSubmit(prompt);
    },
    [onQuickSubmit]
  );

  const handlePreviewPlanDoc = useCallback(
    (doc: PlanDocCardData) => {
      storeApi.getState().openPlanDocPreview(doc);
    },
    [storeApi]
  );

  return (
    <Conversation className="min-h-0 flex-1">
      <ConversationContent
        className={
          diffPanelOpen
            ? "gap-3 px-4 pt-4 pb-6"
            : "mx-auto w-full max-w-4xl gap-3 px-4 pt-5 pb-6"
        }
      >
        {messages.length === 0 ? (
          <WorkspaceEmptyState
            authLoaded={authLoaded}
            isConfigured={isConfigured}
            userLogin={userLogin}
            installUrl={installUrl}
            authorizedRepoCount={authorizedRepoCount}
            loadingRepos={loadingRepos}
            activeThreadId={activeThreadId}
            activeRepoFullName={activeRepoFullName}
            sandboxMeta={sandboxMeta}
            sessionInitStatus={sessionInitStatus}
            sessionInitMessage={sessionInitMessage}
            loadingSessionDetail={loadingSessionDetail}
            examples={QUICK_EXAMPLES}
            disabled={running}
            onOpenNewSession={handleOpenNewSession}
            onRefreshRepos={handleRefreshRepos}
            onToggleSetupGuide={handleToggleSetupGuide}
            onDeleteActiveSession={handleDeleteActiveSession}
            onSelectExample={handleSelectExample}
          />
        ) : (
          messages.map((msg, idx) => (
            <TimelineRow
              key={msg.id}
              message={msg}
              isStreamingMessage={
                running &&
                msg.role === "assistant" &&
                idx === messages.length - 1
              }
            />
          ))
        )}

        {pendingInterrupt?.kind === "clarification" ? (
          <ClarificationCard
            key={`clarify-${pendingInterrupt.title}-${pendingInterrupt.questions.length}`}
            interrupt={pendingInterrupt}
            running={running}
            onSubmit={onResumeClarification}
          />
        ) : null}

        {pendingInterrupt?.kind === "plan_review" ? (
          <PlanReviewCard
            interrupt={pendingInterrupt}
            running={running}
            onPreviewDoc={handlePreviewPlanDoc}
            onAction={onResumePlanReview}
          />
        ) : null}

        {localHint ? (
          <Alert className="rounded-lg px-4 py-3">
            <AlertDescription className="flex w-full items-center justify-between gap-2 text-sm text-muted-foreground">
              <span>{localHint}</span>
              <button
                type="button"
                onClick={handleDismissHint}
                className="cursor-pointer text-muted-foreground hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            </AlertDescription>
          </Alert>
        ) : null}

        {error ? (
          <Alert
            variant="destructive"
            className="rounded-lg border-red-500/40 bg-red-500/[0.06] px-4 py-3"
          >
            <AlertDescription className="text-sm whitespace-pre-wrap text-foreground">
              错误：{formatChatError(error)}
            </AlertDescription>
          </Alert>
        ) : null}
      </ConversationContent>
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-6 bg-gradient-to-t from-background via-background/80 to-transparent"
      />
      <ConversationScrollButton className="z-20 shadow-sm" />
    </Conversation>
  );
});
