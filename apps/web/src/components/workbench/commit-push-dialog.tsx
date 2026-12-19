"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  CloudUpload,
  ExternalLink,
  GitBranch,
  Loader2,
} from "lucide-react";
import React, { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { ChangedFileEntry } from "@cloudforge/sandbox/types";
import { buildFallbackAngularCommitMessage } from "@/lib/workbench/commit-message-format";
import { conversationQueryKey } from "@/lib/workbench/conversation-query";
import type { SandboxMeta } from "@/stores/types";
import { useWorkbenchStoreApi } from "@/stores/workbench-store-provider";

export interface CommitPushDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  threadId: string;
  repoFullName: string | null;
  workBranch: string | null;
  baseBranch: string | null;
  changedFiles: ChangedFileEntry[];
  unpushedCommitCount?: number;
}

export const CommitPushDialog = React.memo(function CommitPushDialog({
  open,
  onOpenChange,
  threadId,
  repoFullName,
  workBranch,
  baseBranch,
  changedFiles,
  unpushedCommitCount = 0,
}: CommitPushDialogProps) {
  const storeApi = useWorkbenchStoreApi();
  const queryClient = useQueryClient();
  const [commitMessage, setCommitMessage] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<{
    commitSha: string;
    workBranch: string;
    compareUrl: string;
    prUrl: string | null;
    prNumber: number | null;
    committed: boolean;
    pushed: boolean;
  } | null>(null);

  useEffect(() => {
    if (!open) return;
    setErrorMsg(null);
    setLastResult(null);
    const store = storeApi.getState();
    const suggestedFromStore =
      store.threadId === threadId
        ? store.prTitle.trim() ||
          (store.pendingInterrupt?.kind === "publish_pr"
            ? (store.pendingInterrupt.suggestedCommitMessage?.trim() ?? "")
            : "")
        : "";
    setCommitMessage((prev) => {
      if (prev.trim()) return prev;
      return (
        suggestedFromStore ||
        buildFallbackAngularCommitMessage({ changedFiles })
      );
    });
  }, [changedFiles, open, storeApi, threadId]);

  const hasDirtyFiles = changedFiles.length > 0;

  const handleSubmit = useCallback(
    async (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      const trimmed = commitMessage.trim();
      if ((hasDirtyFiles && !trimmed) || submitting) return;

      setSubmitting(true);
      setErrorMsg(null);

      try {
        const res = await fetch(
          `/api/agent/sessions/${encodeURIComponent(threadId)}/git-push`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              mode: "commit_and_push",
              commitMessage: trimmed,
            }),
          }
        );

        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          commitSha?: string;
          committed?: boolean;
          pushed?: boolean;
          workBranch?: string;
          compareUrl?: string;
          prUrl?: string | null;
          prNumber?: number | null;
          changedFiles?: ChangedFileEntry[];
          diff?: string;
          branchChangedFiles?: ChangedFileEntry[];
          branchDiff?: string;
          unpushedCommitCount?: number;
          branchCommitCount?: number;
          sandboxMeta?: SandboxMeta;
          recreated?: boolean;
        };

        if (!res.ok || !data.ok) {
          throw new Error(data.error || `Commit & Push 失败 (HTTP ${res.status})`);
        }

        const store = storeApi.getState();
        if (data.sandboxMeta) {
          store.patchLocalSession(threadId, {
            sandboxId: data.sandboxMeta.sandboxId,
            baseBranch: data.sandboxMeta.baseBranch,
            workBranch: data.sandboxMeta.workBranch,
          });
          if (store.threadId === threadId) {
            store.setSandboxMeta(data.sandboxMeta);
          }
        }
        if (store.threadId === threadId) {
          store.applyDiff({
            changedFiles: data.changedFiles ?? [],
            diffText: data.diff ?? "",
            branchChangedFiles: data.branchChangedFiles ?? [],
            branchDiffText: data.branchDiff ?? "",
            unpushedCommitCount: data.unpushedCommitCount ?? 0,
            branchCommitCount: data.branchCommitCount ?? 0,
            autoOpenPanel: false,
            clearPublishInterrupt:
              (data.changedFiles?.length ?? 0) === 0 && !data.diff?.trim(),
          });
        }
        void queryClient.invalidateQueries({
          queryKey: conversationQueryKey(threadId),
        });

        const pushedBranch = data.workBranch || workBranch || "";
        const sha = data.commitSha || "HEAD";
        setLastResult({
          commitSha: sha,
          workBranch: pushedBranch,
          compareUrl: data.compareUrl || "",
          prUrl: data.prUrl ?? null,
          prNumber: data.prNumber ?? null,
          committed: Boolean(data.committed),
          pushed: Boolean(data.pushed),
        });

        store.pushToast({
          kind: "success",
          text:
            data.committed || data.pushed
              ? `已成功提交并推送至分支 ${pushedBranch} (${sha})`
              : `分支 ${pushedBranch} 已与远端保持同步 (${sha})`,
        });
      } catch (err) {
        setErrorMsg(
          err instanceof Error ? err.message : "Commit & Push 执行失败"
        );
      } finally {
        setSubmitting(false);
      }
    },
    [commitMessage, hasDirtyFiles, queryClient, storeApi, submitting, threadId, workBranch]
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="rounded-2xl sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <CloudUpload className="size-4 text-foreground" />
            <span>手动 Commit &amp; Push</span>
          </DialogTitle>
          <DialogDescription>
            将当前 E2B 云端沙箱中的修改提交并推送到 GitHub 工作分支。
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5 rounded-lg border border-border bg-secondary/40 px-3 py-2.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">目标仓库</span>
              <span className="truncate font-mono font-medium text-foreground">
                {repoFullName || "-"}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">推送分支</span>
              <span className="inline-flex items-center gap-1 font-mono font-medium text-foreground">
                <GitBranch className="size-3 text-muted-foreground" />
                {workBranch || "-"}
                {baseBranch ? (
                  <span className="text-muted-foreground font-normal">
                    (base: {baseBranch})
                  </span>
                ) : null}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">待提交变更</span>
              <span className="font-mono text-foreground">
                {changedFiles.length} 个文件
                {unpushedCommitCount > 0
                  ? ` · ${unpushedCommitCount} 个本地提交待推送`
                  : ""}
              </span>
            </div>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="manual-commit-message"
              className="text-xs font-medium text-foreground"
            >
              Commit Message
            </label>
            <Input
              id="manual-commit-message"
              value={commitMessage}
              onChange={(e) => setCommitMessage(e.target.value)}
              disabled={submitting}
              maxLength={200}
              placeholder="例如：feat: 优化右侧代码审阅与工作区信息卡片"
              className="font-mono text-xs"
              autoFocus
            />
          </div>

          {errorMsg ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-400"
            >
              <AlertCircle className="mt-0.5 size-4 shrink-0" />
              <span className="leading-relaxed">{errorMsg}</span>
            </div>
          ) : null}

          {lastResult ? (
            <div className="space-y-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2.5 text-xs text-emerald-700 dark:text-emerald-300">
              <div className="font-medium">
                {lastResult.committed || lastResult.pushed
                  ? `推送成功 · ${lastResult.workBranch} @ ${lastResult.commitSha}`
                  : `远端已是最新 · ${lastResult.workBranch} @ ${lastResult.commitSha}`}
              </div>
              <div className="flex flex-wrap items-center gap-3">
                {lastResult.prUrl ? (
                  <a
                    href={lastResult.prUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 underline underline-offset-4 hover:opacity-80"
                  >
                    查看 PR #{lastResult.prNumber}
                    <ExternalLink className="size-3" />
                  </a>
                ) : null}
                {lastResult.compareUrl ? (
                  <a
                    href={lastResult.compareUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 underline underline-offset-4 hover:opacity-80"
                  >
                    在 GitHub 查看分支对比
                    <ExternalLink className="size-3" />
                  </a>
                ) : null}
              </div>
            </div>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={submitting}
              onClick={() => onOpenChange(false)}
            >
              关闭
            </Button>
            <Button
              type="submit"
              size="sm"
              disabled={submitting || (hasDirtyFiles && !commitMessage.trim())}
              className="gap-1.5"
            >
              {submitting ? (
                <>
                  <Loader2 className="size-3.5 animate-spin" />
                  {hasDirtyFiles ? "正在 Commit & Push..." : "正在 Push..."}
                </>
              ) : (
                <>
                  <CloudUpload className="size-3.5" />
                  {hasDirtyFiles ? "Commit & Push" : "Push 到远端分支"}
                </>
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
});
