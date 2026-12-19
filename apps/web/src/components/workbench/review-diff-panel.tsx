"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
  FileDiff as FileDiffIcon,
  GitBranch,
  GitCommitHorizontal,
  RefreshCw,
} from "lucide-react";
import React, { useCallback, useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { DiffViewer } from "@/components/DiffViewer";
import { Button } from "@/components/ui/button";
import {
  type DirectGitActionMode,
  PublishReviewCard,
} from "@/components/workbench/publish-review-card";
import type { PublishResumeAction } from "@/hooks/use-workbench-chat";
import type { ChangedFileEntry } from "@cloudforge/sandbox/types";
import type { AgentInterruptPayload } from "@/lib/unified-agent/graph";
import { cn } from "@/lib/utils";
import { conversationQueryKey } from "@/lib/workbench/conversation-query";
import type { SandboxMeta, SessionItem } from "@/stores/types";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

type DiffScope = "local" | "branch";

export interface ReviewDiffPanelProps {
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
  onResume: (action: PublishResumeAction) => void;
}

export const ReviewDiffPanel = React.memo(function ReviewDiffPanel({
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
  onResume,
}: ReviewDiffPanelProps) {
  const storeApi = useWorkbenchStoreApi();
  const queryClient = useQueryClient();

  const [selectedScope, setSelectedScope] = useState<DiffScope | null>(null);
  const [gitActionLoading, setGitActionLoading] =
    useState<DirectGitActionMode | null>(null);
  const [refreshingDiff, setRefreshingDiff] = useState(false);
  const [gitActionError, setGitActionError] = useState<string | null>(null);

  // 切换会话时重置局部视图状态
  useEffect(() => {
    setSelectedScope(null);
    setGitActionError(null);
    setGitActionLoading(null);
    setRefreshingDiff(false);
  }, [threadId]);

  const {
    isCurrentThread,
    storePendingInterrupt,
    authMode,
    storeRepoFullName,
    storeBaseBranch,
    storeSandboxMeta,
    storePrNumber,
    storePrUrl,
    storePrState,
    storeChangedFiles,
    storeDiffText,
    storeBranchChangedFiles,
    storeBranchDiffText,
    storeUnpushedCommitCount,
    storeBranchCommitCount,
    prTitle,
    reviseFeedback,
  } = useWorkbenchStore(
    useShallow((s) => ({
      isCurrentThread: s.threadId === threadId,
      storePendingInterrupt: s.pendingInterrupt,
      authMode: s.authMode,
      storeRepoFullName: s.activeRepoFullName,
      storeBaseBranch: s.activeBaseBranch,
      storeSandboxMeta: s.sandboxMeta,
      storePrNumber: s.activePrNumber,
      storePrUrl: s.activePrUrl,
      storePrState: s.activePrState,
      storeChangedFiles: s.changedFiles,
      storeDiffText: s.diffText,
      storeBranchChangedFiles: s.branchChangedFiles,
      storeBranchDiffText: s.branchDiffText,
      storeUnpushedCommitCount: s.unpushedCommitCount,
      storeBranchCommitCount: s.branchCommitCount,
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

  const localChangedFiles = isCurrentThread
    ? storeChangedFiles
    : (fallbackChangedFiles ?? []);
  const localDiffText = isCurrentThread
    ? storeDiffText
    : (fallbackDiffText ?? "");

  const rawBranchChangedFiles = isCurrentThread
    ? storeBranchChangedFiles
    : (fallbackBranchChangedFiles ?? []);
  const rawBranchDiffText = isCurrentThread
    ? storeBranchDiffText
    : (fallbackBranchDiffText ?? "");

  const branchChangedFiles =
    rawBranchChangedFiles.length > 0 || rawBranchDiffText.trim()
      ? rawBranchChangedFiles
      : localChangedFiles;
  const branchDiffText =
    rawBranchDiffText.trim() || rawBranchChangedFiles.length > 0
      ? rawBranchDiffText
      : localDiffText;

  const unpushedCommitCount = isCurrentThread
    ? storeUnpushedCommitCount
    : (fallbackUnpushedCommitCount ?? 0);
  const branchCommitCount = isCurrentThread
    ? storeBranchCommitCount
    : (fallbackBranchCommitCount ?? 0);

  const pendingInterrupt = isCurrentThread
    ? storePendingInterrupt
    : (fallbackPendingInterrupt ?? null);
  const publishInterrupt =
    pendingInterrupt?.kind === "publish_pr" ? pendingInterrupt : null;

  const repoFullName =
    publishInterrupt?.repoFullName ||
    (isCurrentThread ? storeRepoFullName : null) ||
    fallbackSession?.repoFullName ||
    "";
  const baseBranch =
    publishInterrupt?.baseBranch ||
    (isCurrentThread
      ? storeSandboxMeta?.baseBranch || storeBaseBranch
      : null) ||
    fallbackSession?.baseBranch ||
    "main";
  const workBranch =
    publishInterrupt?.workBranch ||
    (isCurrentThread ? storeSandboxMeta?.workBranch : null) ||
    fallbackSession?.workBranch ||
    baseBranch;

  const prNumber =
    publishInterrupt?.existingPrNumber ??
    (isCurrentThread ? storePrNumber : fallbackSession?.prNumber) ??
    null;
  const prUrl =
    publishInterrupt?.existingPrUrl ??
    (isCurrentThread ? storePrUrl : fallbackSession?.prUrl) ??
    null;
  const prState = isCurrentThread
    ? storePrState
    : (fallbackSession?.prState ?? null);
  const isPrLocked = prState === "merged" || prState === "closed";

  const hasGitHubAppWriteAccess = Boolean(
    authMode === "github_app" || publishInterrupt?.hasGithubToken
  );

  const hasLocalChanges =
    localChangedFiles.length > 0 || Boolean(localDiffText.trim());
  const hasBranchChanges =
    branchChangedFiles.length > 0 || Boolean(branchDiffText.trim());
  const hasAnyBranchActivity =
    Boolean(publishInterrupt) ||
    hasLocalChanges ||
    unpushedCommitCount > 0 ||
    hasBranchChanges;

  // 智能默认视图：有待提交本地变更时默认看「待提交变更」，否则有分支变更时默认看「分支全部变更」
  const activeScope: DiffScope =
    selectedScope ??
    (hasLocalChanges ? "local" : hasBranchChanges ? "branch" : "local");

  const handleRefreshDiff = useCallback(async () => {
    if (running || refreshingDiff || isPrLocked) return;
    setRefreshingDiff(true);
    setGitActionError(null);
    try {
      const res = await fetch(
        `/api/agent/sessions/${encodeURIComponent(threadId)}/diff`,
        { method: "GET", cache: "no-store" }
      );
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        changedFiles?: ChangedFileEntry[];
        diff?: string;
        branchChangedFiles?: ChangedFileEntry[];
        branchDiff?: string;
        unpushedCommitCount?: number;
        branchCommitCount?: number;
        sandboxMeta?: SandboxMeta;
      };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `刷新 Diff 失败 (HTTP ${res.status})`);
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
    } catch (err) {
      setGitActionError(
        err instanceof Error ? err.message : "刷新云端沙箱 Diff 失败"
      );
    } finally {
      setRefreshingDiff(false);
    }
  }, [isPrLocked, queryClient, refreshingDiff, running, storeApi, threadId]);

  const handleDirectGitAction = useCallback(
    async (mode: DirectGitActionMode) => {
      if (running || gitActionLoading || isPrLocked) return;
      setGitActionLoading(mode);
      setGitActionError(null);

      try {
        const store = storeApi.getState();
        const trimmedTitle = store.prTitle.trim();

        const res = await fetch(
          `/api/agent/sessions/${encodeURIComponent(threadId)}/git-push`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              mode,
              commitMessage: trimmedTitle,
              prTitle: trimmedTitle || undefined,
            }),
          }
        );

        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          mode?: DirectGitActionMode;
          commitSha?: string;
          committed?: boolean;
          pushed?: boolean;
          prUpdated?: boolean;
          workBranch?: string;
          prUrl?: string | null;
          prNumber?: number | null;
          changedFiles?: ChangedFileEntry[];
          diff?: string;
          branchChangedFiles?: ChangedFileEntry[];
          branchDiff?: string;
          unpushedCommitCount?: number;
          branchCommitCount?: number;
          sandboxMeta?: SandboxMeta;
        };

        if (!res.ok || !data.ok) {
          throw new Error(data.error || `Git 操作失败 (HTTP ${res.status})`);
        }

        const latestStore = storeApi.getState();
        const nextLocalFiles = data.changedFiles ?? [];
        const nextLocalDiff = data.diff ?? "";
        const nextBranchFiles = data.branchChangedFiles ?? [];
        const nextBranchDiff = data.branchDiff ?? "";

        if (data.sandboxMeta) {
          latestStore.patchLocalSession(threadId, {
            sandboxId: data.sandboxMeta.sandboxId,
            baseBranch: data.sandboxMeta.baseBranch,
            workBranch: data.sandboxMeta.workBranch,
          });
          if (latestStore.threadId === threadId) {
            latestStore.setSandboxMeta(data.sandboxMeta);
          }
        }

        if (mode === "create_pr" && data.prUrl && data.prNumber) {
          latestStore.patchLocalSession(threadId, {
            status: "pr_open",
            prUrl: data.prUrl,
            prNumber: data.prNumber,
            prState: "open",
            updatedAt: Date.now(),
          });
          if (latestStore.threadId === threadId) {
            latestStore.setActivePrInfo({
              prUrl: data.prUrl,
              prNumber: data.prNumber,
              prState: "open",
            });
          }
        } else if (nextLocalFiles.length === 0 && !nextLocalDiff.trim()) {
          const existingSession = latestStore.sessions.find(
            (s) => s.id === threadId
          );
          if (existingSession?.status === "awaiting_approval") {
            latestStore.patchLocalSession(threadId, {
              status: existingSession.prNumber ? "pr_open" : "ready",
              updatedAt: Date.now(),
            });
          }
        }

        if (latestStore.threadId === threadId) {
          latestStore.applyDiff({
            changedFiles: nextLocalFiles,
            diffText: nextLocalDiff,
            branchChangedFiles: nextBranchFiles,
            branchDiffText: nextBranchDiff,
            unpushedCommitCount: data.unpushedCommitCount ?? 0,
            branchCommitCount: data.branchCommitCount ?? 0,
            autoOpenPanel: false,
            clearPublishInterrupt:
              nextLocalFiles.length === 0 && !nextLocalDiff.trim(),
          });
        }

        // 提交完成后若工作区已干净且分支仍有变更，自动切到「分支全部变更」视图
        if (
          nextLocalFiles.length === 0 &&
          !nextLocalDiff.trim() &&
          (nextBranchFiles.length > 0 || Boolean(nextBranchDiff.trim()))
        ) {
          setSelectedScope("branch");
        }

        void queryClient.invalidateQueries({
          queryKey: conversationQueryKey(threadId),
        });

        const pushedBranch = data.workBranch || workBranch;
        const sha = data.commitSha || "HEAD";
        const toastText =
          mode === "commit"
            ? `已在云端沙箱完成本地提交 (${sha})`
            : mode === "create_pr" && data.prNumber
              ? data.prUpdated
                ? `已推送新提交并更新 PR #${data.prNumber} (${sha})`
                : `已推送分支 ${pushedBranch} 并创建 PR #${data.prNumber}`
              : data.committed || data.pushed
                ? `已成功提交并推送至分支 ${pushedBranch} (${sha})`
                : `分支 ${pushedBranch} 已与远端保持同步 (${sha})`;

        latestStore.pushToast({
          kind: "success",
          text: toastText,
        });
      } catch (err) {
        setGitActionError(
          err instanceof Error ? err.message : "Git 操作执行失败"
        );
      } finally {
        setGitActionLoading(null);
      }
    },
    [gitActionLoading, isPrLocked, queryClient, running, storeApi, threadId, workBranch]
  );

  const displayedChangedFiles =
    activeScope === "local" ? localChangedFiles : branchChangedFiles;
  const displayedDiffText =
    activeScope === "local" ? localDiffText : branchDiffText;

  const emptyStateNode =
    activeScope === "local" ? (
      <div className="flex flex-col items-center justify-center gap-2.5 rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
        <GitCommitHorizontal className="size-5 opacity-50" />
        <span>
          {hasBranchChanges
            ? "当前工作区已干净，没有待提交的本地变更。"
            : "暂无代码变更。云端沙箱中的修改会实时汇总到这里。"}
        </span>
        {hasBranchChanges ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={() => setSelectedScope("branch")}
            className="mt-1 gap-1.5 text-xs"
          >
            <GitBranch className="size-3.5" />
            查看分支全部变更 (vs {baseBranch})
          </Button>
        ) : !isPrLocked ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={running || refreshingDiff}
            onClick={() => void handleRefreshDiff()}
            className="mt-1 gap-1.5 text-xs text-muted-foreground"
          >
            <RefreshCw
              className={cn("size-3.5", refreshingDiff && "animate-spin")}
            />
            从沙箱刷新变更
          </Button>
        ) : null}
      </div>
    ) : (
      <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
        <FileDiffIcon className="size-5 opacity-50" />
        <span>当前分支相对 {baseBranch} 暂无任何变更。</span>
      </div>
    );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3.5">
      {!isPrLocked && hasAnyBranchActivity ? (
        <PublishReviewCard
          repoFullName={repoFullName}
          baseBranch={baseBranch}
          workBranch={workBranch}
          hasWriteAccess={hasGitHubAppWriteAccess}
          running={running}
          isPendingInterrupt={Boolean(publishInterrupt)}
          localChangedCount={localChangedFiles.length}
          hasLocalDiff={hasLocalChanges}
          branchChangedCount={branchChangedFiles.length}
          hasBranchDiff={hasBranchChanges}
          unpushedCommitCount={unpushedCommitCount}
          branchCommitCount={branchCommitCount}
          existingPrNumber={prNumber}
          existingPrUrl={prUrl}
          prTitle={prTitle}
          reviseFeedback={reviseFeedback}
          gitActionLoading={gitActionLoading}
          refreshingDiff={refreshingDiff}
          gitActionError={gitActionError}
          onPrTitleChange={handlePrTitleChange}
          onReviseFeedbackChange={handleReviseFeedbackChange}
          onDirectGitAction={(mode) => void handleDirectGitAction(mode)}
          onResumeInterrupt={publishInterrupt ? onResume : undefined}
          onRefreshDiff={() => void handleRefreshDiff()}
        />
      ) : null}

      {/* 双视图 Diff 切换：本地待提交变动 vs 整个分支相比主分支变动 */}
      {hasAnyBranchActivity ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-secondary/35 p-1">
          <div
            role="tablist"
            aria-label="Diff 对比范围切换"
            className="grid flex-1 grid-cols-2 gap-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeScope === "local"}
              onClick={() => setSelectedScope("local")}
              title="当前工作区尚未 git commit 的本地改动（对比 HEAD）"
              className={cn(
                "inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors",
                activeScope === "local"
                  ? "bg-background text-foreground shadow-2xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <GitCommitHorizontal className="size-3.5 shrink-0" />
              <span className="truncate">待提交变更</span>
              <span
                className={cn(
                  "inline-flex h-4.5 min-w-4.5 items-center justify-center rounded px-1 font-mono text-[11px]",
                  localChangedFiles.length > 0
                    ? "bg-amber-500/20 text-amber-800 dark:text-amber-300"
                    : "bg-secondary text-muted-foreground"
                )}
              >
                {localChangedFiles.length}
              </span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeScope === "branch"}
              onClick={() => setSelectedScope("branch")}
              title={`整个分支相对基准主分支 ${baseBranch} 的全部变更（含已提交与未提交）`}
              className={cn(
                "inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors",
                activeScope === "branch"
                  ? "bg-background text-foreground shadow-2xs"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <GitBranch className="size-3.5 shrink-0" />
              <span className="truncate">分支全部 (vs {baseBranch})</span>
              <span className="inline-flex h-4.5 min-w-4.5 items-center justify-center rounded bg-secondary px-1 font-mono text-[11px] text-foreground">
                {branchChangedFiles.length}
              </span>
            </button>
          </div>
        </div>
      ) : null}

      <DiffViewer
        key={`${threadId}-${activeScope}`}
        changedFiles={displayedChangedFiles}
        diff={displayedDiffText}
        emptyState={emptyStateNode}
      />
    </div>
  );
});
