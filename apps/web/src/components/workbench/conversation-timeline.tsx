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
import type {
  AgentInterruptPayload,
  ClarificationAnswerItem,
} from "@/lib/unified-agent/graph";
import { QUICK_EXAMPLES } from "@/lib/workbench/commands";
import { formatChatError } from "@/lib/workbench/errors";
import type { SessionUsageSummary } from "@/lib/workbench/usage-format";
import type { SandboxMeta, SessionInitStatus } from "@/stores/types";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

const loadTimelineRowModule = () => import("@/components/TimelineRow");

// 代码分片按需加载，同时开启 SSR 以便 `/conversations/[threadId]` 直接在服务端渲染完整消息 HTML（bundle-dynamic-imports + SSR）
const TimelineRow = dynamic(
  () => loadTimelineRowModule().then((m) => m.TimelineRow),
  { ssr: true }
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
  diffPanelOpen?: boolean;
  /** 全会话累计用量汇总，用于统一消息底部与右上角卡片的缓存命中率展示 */
  sessionUsage?: SessionUsageSummary | null;
  /** SSR 首屏水合前用于直接渲染服务端传入的待处理中断卡片 */
  overridePendingInterrupt?: AgentInterruptPayload | null;
  /** SSR 首屏水合前用于直接渲染空会话上下文（避免短暂闪回首页欢迎态） */
  overrideSessionContext?: {
    threadId: string;
    repoFullName: string;
    sandboxMeta: SandboxMeta | null;
    status: string;
  };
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

function inferOverrideInitStatus(status: string): SessionInitStatus {
  if (status === "initializing") return "initializing";
  if (status === "cloning") return "cloning";
  if (status === "failed") return "error";
  return "ready";
}

export const ConversationTimeline = React.memo(function ConversationTimeline({
  messages,
  running,
  error,
  diffPanelOpen = false,
  sessionUsage = null,
  overridePendingInterrupt,
  overrideSessionContext,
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

  const effectiveThreadId = overrideSessionContext?.threadId ?? activeThreadId;
  const effectiveRepoFullName =
    overrideSessionContext?.repoFullName ?? activeRepoFullName;
  const effectiveSandboxMeta = overrideSessionContext
    ? overrideSessionContext.sandboxMeta
    : sandboxMeta;
  const effectiveInitStatus = overrideSessionContext
    ? inferOverrideInitStatus(overrideSessionContext.status)
    : sessionInitStatus;
  const effectivePendingInterrupt =
    overridePendingInterrupt !== undefined
      ? overridePendingInterrupt
      : pendingInterrupt;

  const handlePreviewPlanDoc = useCallback(
    (doc: PlanDocCardData) => {
      storeApi
        .getState()
        .openPlanDocPreview(doc, effectiveThreadId ?? undefined);
    },
    [effectiveThreadId, storeApi]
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
            activeThreadId={effectiveThreadId}
            activeRepoFullName={effectiveRepoFullName}
            sandboxMeta={effectiveSandboxMeta}
            sessionInitStatus={effectiveInitStatus}
            sessionInitMessage={sessionInitMessage}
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
              sessionCacheHitRate={sessionUsage?.cacheHitRate}
              sessionCachedInputTokens={sessionUsage?.cachedInputTokens}
              sessionCacheMissInputTokens={sessionUsage?.cacheMissInputTokens}
            />
          ))
        )}

        {effectivePendingInterrupt?.kind === "clarification" ? (
          <ClarificationCard
            key={`clarify-${effectivePendingInterrupt.title}-${effectivePendingInterrupt.questions.length}`}
            interrupt={effectivePendingInterrupt}
            running={running}
            onSubmit={onResumeClarification}
          />
        ) : null}

        {effectivePendingInterrupt?.kind === "plan_review" ? (
          <PlanReviewCard
            interrupt={effectivePendingInterrupt}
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
