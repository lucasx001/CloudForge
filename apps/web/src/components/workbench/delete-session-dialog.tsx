"use client";

import React, { useCallback, useMemo, useState } from "react";
import { FolderGit2, GitBranch, Loader2, Trash2 } from "lucide-react";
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

export interface DeleteSessionDialogProps {
  onConfirmDelete: (sessionId: string) => Promise<void>;
}

interface DeleteSessionPreview {
  id: string;
  title: string;
  repoFullName: string | null;
  workBranch: string | null;
}

export const DeleteSessionDialog = React.memo(function DeleteSessionDialog({
  onConfirmDelete,
}: DeleteSessionDialogProps) {
  const storeApi = useWorkbenchStoreApi();
  const {
    sessionId,
    sessions,
    deletingSessionIds,
    activeThreadId,
    activeRepoFullName,
  } = useWorkbenchStore(
    useShallow((s) => ({
      sessionId: s.deleteConfirmSessionId,
      sessions: s.sessions,
      deletingSessionIds: s.deletingSessionIds,
      activeThreadId: s.threadId,
      activeRepoFullName: s.activeRepoFullName,
    }))
  );

  const targetSession = useMemo(
    () =>
      sessionId
        ? (sessions.find((item) => item.id === sessionId) ?? null)
        : null,
    [sessionId, sessions]
  );

  const isDeleting = Boolean(sessionId && deletingSessionIds[sessionId]);

  const repoFullName =
    targetSession?.repoFullName ??
    (sessionId && sessionId === activeThreadId ? activeRepoFullName : null);

  const displayTitle = targetSession
    ? targetSession.taskPrompt && targetSession.taskPrompt !== "新会话"
      ? targetSession.taskPrompt
      : `${targetSession.repoFullName} 新会话`
    : repoFullName
      ? `${repoFullName} 会话`
      : "该会话";

  const [cachedInfo, setCachedInfo] = useState<DeleteSessionPreview | null>(
    null
  );

  const liveInfo = useMemo<DeleteSessionPreview | null>(
    () =>
      sessionId
        ? {
            id: sessionId,
            title: displayTitle,
            repoFullName,
            workBranch: targetSession?.workBranch ?? null,
          }
        : null,
    [displayTitle, repoFullName, sessionId, targetSession?.workBranch]
  );

  if (
    liveInfo &&
    (cachedInfo?.id !== liveInfo.id ||
      cachedInfo.title !== liveInfo.title ||
      cachedInfo.repoFullName !== liveInfo.repoFullName ||
      cachedInfo.workBranch !== liveInfo.workBranch)
  ) {
    setCachedInfo(liveInfo);
  }

  const displayInfo = liveInfo ?? cachedInfo;

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (isDeleting) return;
      if (!nextOpen) {
        storeApi.getState().setDeleteConfirmSessionId(null);
      }
    },
    [isDeleting, storeApi]
  );

  const handleConfirm = useCallback(() => {
    if (!sessionId || isDeleting) return;
    void onConfirmDelete(sessionId);
  }, [isDeleting, onConfirmDelete, sessionId]);

  return (
    <Dialog open={Boolean(sessionId)} onOpenChange={handleOpenChange}>
      <DialogContent
        showCloseButton={!isDeleting}
        className="border-border bg-background text-foreground shadow-xl sm:max-w-md"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base font-semibold tracking-tight">
            <Trash2 className="size-4 text-destructive" />
            <span>确认删除会话</span>
          </DialogTitle>
          <DialogDescription className="text-sm leading-relaxed text-muted-foreground">
            删除后将永久移除该会话的对话记录与附件，并立即停止运行中的任务、销毁对应的
            E2B 云端沙箱。此操作无法撤销。
          </DialogDescription>
        </DialogHeader>

        {displayInfo ? (
          <div className="min-w-0 space-y-1.5 overflow-hidden rounded-md border border-border bg-muted/40 px-3.5 py-2.5 text-[13px]">
            <div
              title={displayInfo.title}
              className="line-clamp-2 break-words font-medium text-foreground"
            >
              {displayInfo.title}
            </div>
            {displayInfo.repoFullName || displayInfo.workBranch ? (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                {displayInfo.repoFullName ? (
                  <span className="inline-flex max-w-full min-w-0 items-center gap-1.5 font-mono">
                    <FolderGit2 className="size-3.5 shrink-0" />
                    <span className="truncate">{displayInfo.repoFullName}</span>
                  </span>
                ) : null}
                {displayInfo.workBranch ? (
                  <span className="inline-flex max-w-full min-w-0 items-center gap-1 font-mono">
                    <GitBranch className="size-3 shrink-0" />
                    <span className="truncate">{displayInfo.workBranch}</span>
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        <DialogFooter className="gap-2 sm:justify-end">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={isDeleting}
            onClick={() => handleOpenChange(false)}
            className="h-9 text-[13px] shadow-none"
          >
            取消
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={isDeleting}
            onClick={handleConfirm}
            className="h-9 gap-1.5 text-[13px] font-medium shadow-none"
          >
            {isDeleting ? (
              <>
                <Loader2 className="size-3.5 animate-spin" />
                正在删除...
              </>
            ) : (
              <>
                <Trash2 className="size-3.5" />
                确认删除
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
});
