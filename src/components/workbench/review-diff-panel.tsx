"use client";

import React, { useCallback } from "react";
import { useShallow } from "zustand/react/shallow";
import { DiffViewer } from "@/components/DiffViewer";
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
    isCurrentThread,
    storePendingInterrupt,
    authMode,
    storeChangedFiles,
    storeDiffText,
    prTitle,
    reviseFeedback,
  } = useWorkbenchStore(
    useShallow((s) => ({
      isCurrentThread: s.threadId === threadId,
      storePendingInterrupt: s.pendingInterrupt,
      authMode: s.authMode,
      storeChangedFiles: s.changedFiles,
      storeDiffText: s.diffText,
      prTitle: s.prTitle,
      reviseFeedback: s.reviseFeedback,
    }))
  );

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
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3.5">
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
  );
});
