"use client";

import React, { useCallback } from "react";
import {
  ExternalLink,
  GitPullRequestClosed,
  Loader2,
  RotateCcw,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

export interface ClosedPrReopenDialogProps {
  onReopenPr: () => void;
}

export const ClosedPrReopenDialog = React.memo(function ClosedPrReopenDialog({
  onReopenPr,
}: ClosedPrReopenDialogProps) {
  const storeApi = useWorkbenchStoreApi();
  const {
    open,
    reopeningPr,
    activeRepoFullName,
    activePrNumber,
    activePrUrl,
  } = useWorkbenchStore(
    useShallow((s) => ({
      open: s.closedPrDialogOpen,
      reopeningPr: s.reopeningPr,
      activeRepoFullName: s.activeRepoFullName,
      activePrNumber: s.activePrNumber,
      activePrUrl: s.activePrUrl,
    }))
  );

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (reopeningPr) return;
      storeApi.getState().setClosedPrDialogOpen(nextOpen);
    },
    [reopeningPr, storeApi]
  );

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="border-border bg-background text-foreground shadow-xl sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm font-semibold tracking-tight">
            <GitPullRequestClosed className="size-4 text-muted-foreground" />
            <span>
              {activePrNumber
                ? `PR #${activePrNumber} 已关闭`
                : "关联的 Pull Request 已关闭"}
            </span>
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed text-muted-foreground">
            该会话对应的 Pull Request 已被关闭，云端 E2B 沙箱已按完成策略自动销毁。
            如需在当前会话继续修改代码并推送更新，请先重新打开该 PR 并重新分配云端沙箱。
          </DialogDescription>
        </DialogHeader>

        {activeRepoFullName && activePrNumber ? (
          <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-secondary/40 px-3 py-2 text-xs">
            <span className="truncate font-mono text-foreground">
              {activeRepoFullName} #{activePrNumber}
            </span>
            {activePrUrl ? (
              <a
                href={activePrUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
              >
                查看 PR
                <ExternalLink className="size-3" />
              </a>
            ) : null}
          </div>
        ) : null}

        <DialogFooter className="gap-2 sm:justify-end">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={reopeningPr}
            onClick={() => handleOpenChange(false)}
            className="text-xs shadow-none"
          >
            暂不操作
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={reopeningPr}
            onClick={onReopenPr}
            className="gap-1.5 text-xs font-medium shadow-none"
          >
            {reopeningPr ? (
              <>
                <Loader2 className="size-3.5 animate-spin" />
                正在 Reopen PR 并分配沙箱...
              </>
            ) : (
              <>
                <RotateCcw className="size-3.5" />
                Reopen PR 并重新分配沙箱
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
});
