"use client";

import React, { useCallback } from "react";
import { FileDiff, PanelRightClose } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { DiffViewer } from "@/components/DiffViewer";
import { Button } from "@/components/ui/button";
import { PublishReviewCard } from "@/components/workbench/publish-review-card";
import type { PublishResumeAction } from "@/hooks/use-workbench-chat";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

export interface ReviewDiffPanelProps {
  running: boolean;
  onResume: (action: PublishResumeAction) => void;
}

export const ReviewDiffPanel = React.memo(function ReviewDiffPanel({
  running,
  onResume,
}: ReviewDiffPanelProps) {
  const storeApi = useWorkbenchStoreApi();
  const {
    diffPanelOpen,
    pendingInterrupt,
    authMode,
    changedFiles,
    diffText,
    prTitle,
    reviseFeedback,
  } = useWorkbenchStore(
    useShallow((s) => ({
      diffPanelOpen: s.diffPanelOpen,
      pendingInterrupt: s.pendingInterrupt,
      authMode: s.authMode,
      changedFiles: s.changedFiles,
      diffText: s.diffText,
      prTitle: s.prTitle,
      reviseFeedback: s.reviseFeedback,
    }))
  );

  const handleClose = useCallback(() => {
    storeApi.getState().setDiffPanelOpen(false);
  }, [storeApi]);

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

  const publishInterrupt =
    pendingInterrupt?.kind === "publish_pr" ? pendingInterrupt : null;

  const hasGitHubAppWriteAccess = Boolean(
    authMode === "github_app" || publishInterrupt?.hasGithubToken
  );

  return (
    <section className="flex min-h-0 w-full flex-1 flex-col border-t border-border bg-background lg:w-[var(--diff-panel-width,560px)] lg:flex-none lg:shrink-0 lg:border-t-0">
      <div className="flex shrink-0 items-center justify-between border-b border-border px-4 py-2.5">
        <div className="flex items-center gap-2 text-xs font-medium text-foreground">
          <FileDiff className="size-3.5 text-muted-foreground" />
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

        <DiffViewer changedFiles={changedFiles} diff={diffText} />
      </div>
    </section>
  );
});
