"use client";

import React, { useCallback } from "react";
import { FileDiff, PanelRightClose } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { DiffViewer } from "@/components/DiffViewer";
import { Button } from "@/components/ui/button";
import { PublishReviewCard } from "@/components/workbench/publish-review-card";
import type { PublishResumeAction } from "@/hooks/use-workbench-chat";
import type { ChangedFileEntry } from "@/lib/sandbox/types";
import type { AgentInterruptPayload } from "@/lib/unified-agent/graph";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

export interface ReviewDiffPanelProps {
  threadId: string;
  running: boolean;
  fallbackChangedFiles?: ChangedFileEntry[];
  fallbackDiffText?: string;
  fallbackPendingInterrupt?: AgentInterruptPayload | null;
  onResume: (action: PublishResumeAction) => void;
}

export const ReviewDiffPanel = React.memo(function ReviewDiffPanel({
  threadId,
  running,
  fallbackChangedFiles,
  fallbackDiffText,
  fallbackPendingInterrupt,
  onResume,
}: ReviewDiffPanelProps) {
  const storeApi = useWorkbenchStoreApi();
  const {
    diffPanelOpen,
    isCurrentThread,
    storePendingInterrupt,
    authMode,
    storeChangedFiles,
    storeDiffText,
    prTitle,
    reviseFeedback,
  } = useWorkbenchStore(
    useShallow((s) => ({
      diffPanelOpen: Boolean(s.diffPanelOpenByThread[threadId]),
      isCurrentThread: s.threadId === threadId,
      storePendingInterrupt: s.pendingInterrupt,
      authMode: s.authMode,
      storeChangedFiles: s.changedFiles,
      storeDiffText: s.diffText,
      prTitle: s.prTitle,
      reviseFeedback: s.reviseFeedback,
    }))
  );

  const handleClose = useCallback(() => {
    storeApi.getState().setDiffPanelOpen(false, threadId);
  }, [storeApi, threadId]);

  const handlePrTitleChange = useCallback(
    (value: string) => {
      storeApi.getState().setPrTitle(value);
    },
    [storeApi]
  );

  const handleReviseFeedbackChange = useCallback(
    (value: string) => {
      storeApi.getState().setReviseFeedback(value);
    },
    [storeApi]
  );

  if (!diffPanelOpen) return null;

  const changedFiles = isCurrentThread
    ? storeChangedFiles
    : (fallbackChangedFiles ?? []);
  const diffText = isCurrentThread ? storeDiffText : (fallbackDiffText ?? "");
  const pendingInterrupt = isCurrentThread
    ? storePendingInterrupt
    : (fallbackPendingInterrupt ?? null);

  const publishInterrupt =
    pendingInterrupt?.kind === "publish_pr" ? pendingInterrupt : null;

  const hasGitHubAppWriteAccess = Boolean(
    authMode === "github_app" || publishInterrupt?.hasGithubToken
  );

  return (
    <section className="flex min-h-0 w-full flex-1 flex-col bg-sidebar/50 dark:bg-sidebar/25 lg:w-[var(--diff-panel-width,560px)] lg:flex-none lg:shrink-0">
      <div className="flex shrink-0 items-center justify-between px-4 py-3">
        <div className="flex items-center gap-2 text-sm font-medium text-foreground">
          <FileDiff className="size-4 text-muted-foreground" />
          <span>代码变更审阅 ({changedFiles.length})</span>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={handleClose}
          title="收起变更审阅面板"
          className="text-muted-foreground hover:text-foreground"
          aria-label="收起变更审阅面板"
        >
          <PanelRightClose className="size-3.5" />
        </Button>
      </div>

      <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4">
        {publishInterrupt ? (
          <PublishReviewCard
            interrupt={publishInterrupt}
            hasWriteAccess={hasGitHubAppWriteAccess}
            running={running}
            prTitle={prTitle}
            reviseFeedback={reviseFeedback}
            onPrTitleChange={handlePrTitleChange}
            onReviseFeedbackChange={handleReviseFeedbackChange}
            onAction={onResume}
          />
        ) : null}

        <DiffViewer
          key={threadId}
          changedFiles={changedFiles}
          diff={diffText}
        />
      </div>
    </section>
  );
});
