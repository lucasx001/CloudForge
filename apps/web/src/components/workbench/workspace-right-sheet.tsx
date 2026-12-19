"use client";

import {
  Bot,
  FileDiff,
  FileText,
  FolderOpen,
  PanelRightClose,
} from "lucide-react";
import dynamic from "next/dynamic";
import React, { useCallback } from "react";
import { useShallow } from "zustand/react/shallow";
import { Button } from "@/components/ui/button";
import { ReviewDiffPanel } from "@/components/workbench/review-diff-panel";
import type {
  PlanReviewResumeAction,
  PublishResumeAction,
} from "@/hooks/use-workbench-chat";
import type { ChangedFileEntry } from "@cloudforge/sandbox/types";
import type { AgentInterruptPayload } from "@/lib/unified-agent/graph";
import { cn } from "@/lib/utils";
import type { RightPanelTab, SessionItem } from "@/stores/types";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

const RepoFilesSheet = dynamic(
  () =>
    import("@/components/workbench/repo-files-sheet").then(
      (m) => m.RepoFilesSheet
    ),
  {
    ssr: false,
    loading: () => (
      <div className="flex flex-1 flex-col gap-3 p-4">
        <div className="h-5 w-40 animate-pulse rounded bg-secondary/60" />
        <div className="h-40 w-full animate-pulse rounded-lg bg-secondary/40" />
      </div>
    ),
  }
);

const PlanDocPreviewSheet = dynamic(
  () =>
    import("@/components/workbench/plan-doc-preview-sheet").then(
      (m) => m.PlanDocPreviewSheet
    ),
  {
    ssr: false,
    loading: () => (
      <div className="flex flex-1 flex-col gap-3 p-4">
        <div className="h-5 w-44 animate-pulse rounded bg-secondary/60" />
        <div className="h-32 w-full animate-pulse rounded-lg bg-secondary/40" />
      </div>
    ),
  }
);

const SubagentDetailSheet = dynamic(
  () =>
    import("@/components/workbench/subagent-detail-sheet").then(
      (m) => m.SubagentDetailSheet
    ),
  {
    ssr: false,
    loading: () => (
      <div className="flex flex-1 flex-col gap-3 p-4">
        <div className="h-6 w-48 animate-pulse rounded bg-secondary/60" />
        <div className="h-36 w-full animate-pulse rounded-lg bg-secondary/40" />
      </div>
    ),
  }
);

export interface WorkspaceRightSheetProps {
  threadId: string;
  running: boolean;
  fallbackSession?: SessionItem | null;
  fallbackChangedFiles?: ChangedFileEntry[];
  fallbackDiffText?: string;
  fallbackBranchChangedFiles?: ChangedFileEntry[];
  fallbackBranchDiffText?: string;
  fallbackUnpushedCommitCount?: number;
  fallbackBranchCommitCount?: number;
  fallbackPendingInterrupt?: AgentInterruptPayload | null;
  onResumePublish: (action: PublishResumeAction) => void;
  onResumePlanReview: (
    action: PlanReviewResumeAction,
    feedback?: string
  ) => void;
}

/**
 * 统一的右侧工作区面板（Sheet）：
 * 将「变更审阅（Diff）」「仓库文件（Files）」「规划文档（Plan）」整合到同一可拖拽分栏面板中，
 * 支持通过顶部标签页或右上角工作区卡片随时无缝切换。
 */
export const WorkspaceRightSheet = React.memo(function WorkspaceRightSheet({
  threadId,
  running,
  fallbackSession = null,
  fallbackChangedFiles,
  fallbackDiffText,
  fallbackBranchChangedFiles,
  fallbackBranchDiffText,
  fallbackUnpushedCommitCount,
  fallbackBranchCommitCount,
  fallbackPendingInterrupt,
  onResumePublish,
  onResumePlanReview,
}: WorkspaceRightSheetProps) {
  const storeApi = useWorkbenchStoreApi();
  const {
    activeTab,
    isCurrentThread,
    storeRepoFullName,
    storePrState,
    storeChangedFiles,
    storeBranchChangedFiles,
    storeUnpushedCommitCount,
    storePendingInterrupt,
    sessionInitStatus,
    previewPlanDoc,
    inspectedSubagentId,
    subagentsMap,
  } = useWorkbenchStore(
    useShallow((s) => ({
      activeTab: s.rightPanelTabByThread[threadId] ?? null,
      isCurrentThread: s.threadId === threadId,
      storeRepoFullName: s.activeRepoFullName,
      storePrState: s.activePrState,
      storeChangedFiles: s.changedFiles,
      storeBranchChangedFiles: s.branchChangedFiles,
      storeUnpushedCommitCount: s.unpushedCommitCount,
      storePendingInterrupt: s.pendingInterrupt,
      sessionInitStatus: s.sessionInitStatus,
      previewPlanDoc: s.previewPlanDocByThread[threadId] ?? null,
      inspectedSubagentId: s.inspectedSubagentIdByThread[threadId] ?? null,
      subagentsMap: s.subagentsByThread[threadId],
    }))
  );

  const handleSelectTab = useCallback(
    (tab: RightPanelTab) => {
      storeApi.getState().setRightPanelTab(tab, threadId);
    },
    [storeApi, threadId]
  );

  const handleClose = useCallback(() => {
    storeApi.getState().setRightPanelTab(null, threadId);
  }, [storeApi, threadId]);

  if (!activeTab) return null;

  const repoFullName = isCurrentThread
    ? storeRepoFullName || fallbackSession?.repoFullName || null
    : (fallbackSession?.repoFullName ?? null);

  const prState = isCurrentThread
    ? storePrState
    : (fallbackSession?.prState ?? null);
  const isPrLocked = prState === "merged" || prState === "closed";
  const isInitializing =
    isCurrentThread &&
    (sessionInitStatus === "initializing" || sessionInitStatus === "cloning");
  const canLoadFiles = !isPrLocked && !isInitializing;

  const changedFiles = isCurrentThread
    ? storeChangedFiles
    : (fallbackChangedFiles ?? []);
  const branchChangedFiles = isCurrentThread
    ? storeBranchChangedFiles
    : (fallbackBranchChangedFiles ?? []);
  const unpushedCommitCount = isCurrentThread
    ? storeUnpushedCommitCount
    : (fallbackUnpushedCommitCount ?? 0);
  const pendingInterrupt = isCurrentThread
    ? storePendingInterrupt
    : (fallbackPendingInterrupt ?? null);
  const hasPendingPublishInterrupt = pendingInterrupt?.kind === "publish_pr";
  const hasActionableChanges =
    hasPendingPublishInterrupt ||
    changedFiles.length > 0 ||
    unpushedCommitCount > 0;
  const tabBadgeCount =
    changedFiles.length > 0 ? changedFiles.length : branchChangedFiles.length;
  const filesTabChangedEntries =
    branchChangedFiles.length > 0 ? branchChangedFiles : changedFiles;

  const subagentEntries = subagentsMap ? Object.values(subagentsMap) : [];
  const subagentCount = subagentEntries.length;
  const runningSubagentCount = subagentEntries.filter(
    (item) => item.status === "running" || item.status === "queued"
  ).length;
  const hasSubagentsTab = subagentCount > 0 || Boolean(inspectedSubagentId);

  // 若规划文档或子任务上下文已被清空但仍停留在对应标签，回退到 diff
  const effectiveTab: RightPanelTab =
    activeTab === "plan" && !previewPlanDoc
      ? "diff"
      : activeTab === "subagent" && !hasSubagentsTab
        ? "diff"
        : activeTab;

  return (
    <section
      aria-label="工作区右侧面板"
      className="flex min-h-0 w-full flex-1 flex-col border-l border-border/60 bg-sidebar/50 dark:bg-sidebar/25 lg:w-[var(--diff-panel-width,560px)] lg:flex-none lg:shrink-0"
    >
      {/* 统一顶部标签栏 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
        <div
          role="tablist"
          aria-label="右侧面板视图切换"
          className="flex min-w-0 items-center gap-1 overflow-x-auto"
        >
          <button
            type="button"
            role="tab"
            aria-selected={effectiveTab === "diff"}
            onClick={() => handleSelectTab("diff")}
            className={cn(
              "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium transition-colors",
              effectiveTab === "diff"
                ? "bg-accent text-foreground shadow-2xs"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
            )}
          >
            <FileDiff className="size-3.5 shrink-0" />
            <span>变更审阅</span>
            {tabBadgeCount > 0 ? (
              <span
                className={cn(
                  "inline-flex h-4.5 min-w-4.5 items-center justify-center rounded px-1 font-mono text-[11px]",
                  hasActionableChanges && effectiveTab !== "diff"
                    ? "bg-amber-500/25 text-amber-800 dark:text-amber-200"
                    : "bg-secondary text-foreground"
                )}
              >
                {tabBadgeCount}
              </span>
            ) : null}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={effectiveTab === "files"}
            onClick={() => handleSelectTab("files")}
            className={cn(
              "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium transition-colors",
              effectiveTab === "files"
                ? "bg-accent text-foreground shadow-2xs"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
            )}
          >
            <FolderOpen className="size-3.5 shrink-0" />
            <span>仓库文件</span>
          </button>

          {previewPlanDoc ? (
            <button
              type="button"
              role="tab"
              aria-selected={effectiveTab === "plan"}
              onClick={() => handleSelectTab("plan")}
              className={cn(
                "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium transition-colors",
                effectiveTab === "plan"
                  ? "bg-accent text-foreground shadow-2xs"
                  : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
              )}
            >
              <FileText className="size-3.5 shrink-0" />
              <span>规划文档</span>
            </button>
          ) : null}

          {hasSubagentsTab ? (
            <button
              type="button"
              role="tab"
              aria-selected={effectiveTab === "subagent"}
              onClick={() => handleSelectTab("subagent")}
              className={cn(
                "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-[13px] font-medium transition-colors",
                effectiveTab === "subagent"
                  ? "bg-accent text-foreground shadow-2xs"
                  : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
              )}
            >
              <Bot className="size-3.5 shrink-0" />
              <span>子任务</span>
              {subagentCount > 0 ? (
                <span
                  className={cn(
                    "inline-flex h-4.5 min-w-4.5 items-center justify-center rounded px-1 font-mono text-[11px]",
                    runningSubagentCount > 0
                      ? "bg-cyan-500/25 text-cyan-800 dark:text-cyan-200"
                      : "bg-secondary text-foreground"
                  )}
                >
                  {runningSubagentCount > 0
                    ? runningSubagentCount
                    : subagentCount}
                </span>
              ) : null}
            </button>
          ) : null}
        </div>

        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={handleClose}
          title="收起右侧面板"
          aria-label="收起右侧面板"
          className="shrink-0 text-muted-foreground hover:text-foreground"
        >
          <PanelRightClose className="size-4" />
        </Button>
      </div>

      {/* 面板内容区：按当前标签切换渲染 */}
      {effectiveTab === "diff" ? (
        <ReviewDiffPanel
          key={`diff-${threadId}`}
          threadId={threadId}
          running={running}
          fallbackSession={fallbackSession}
          fallbackChangedFiles={fallbackChangedFiles}
          fallbackDiffText={fallbackDiffText}
          fallbackBranchChangedFiles={fallbackBranchChangedFiles}
          fallbackBranchDiffText={fallbackBranchDiffText}
          fallbackUnpushedCommitCount={fallbackUnpushedCommitCount}
          fallbackBranchCommitCount={fallbackBranchCommitCount}
          fallbackPendingInterrupt={fallbackPendingInterrupt}
          onResume={onResumePublish}
        />
      ) : effectiveTab === "files" ? (
        <RepoFilesSheet
          key={`files-${threadId}`}
          threadId={threadId}
          repoFullName={repoFullName}
          hasSandbox={canLoadFiles}
          isPrLocked={isPrLocked}
          changedFiles={filesTabChangedEntries}
        />
      ) : effectiveTab === "plan" ? (
        <PlanDocPreviewSheet
          key={`plan-${threadId}`}
          threadId={threadId}
          running={running}
          onResumePlanReview={onResumePlanReview}
        />
      ) : (
        <SubagentDetailSheet
          key={`subagent-${threadId}`}
          threadId={threadId}
        />
      )}
    </section>
  );
});
