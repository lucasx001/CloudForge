"use client";

import {
  AlertCircle,
  CheckCircle2,
  CloudUpload,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  Loader2,
  RefreshCw,
} from "lucide-react";
import React from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { PublishResumeAction } from "@/hooks/use-workbench-chat";
import { cn } from "@/lib/utils";

export type DirectGitActionMode = "commit" | "commit_and_push" | "create_pr";

export interface PublishReviewCardProps {
  repoFullName: string;
  baseBranch: string;
  workBranch: string;
  hasWriteAccess: boolean;
  running: boolean;
  isPendingInterrupt: boolean;
  localChangedCount: number;
  hasLocalDiff: boolean;
  branchChangedCount: number;
  hasBranchDiff: boolean;
  unpushedCommitCount: number;
  branchCommitCount: number;
  existingPrNumber?: number | null;
  existingPrUrl?: string | null;
  prTitle: string;
  reviseFeedback: string;
  gitActionLoading: DirectGitActionMode | null;
  refreshingDiff: boolean;
  gitActionError: string | null;
  onPrTitleChange: (value: string) => void;
  onReviseFeedbackChange: (value: string) => void;
  onDirectGitAction: (mode: DirectGitActionMode) => void;
  onResumeInterrupt?: (action: PublishResumeAction) => void;
  onRefreshDiff: () => void;
}

export const PublishReviewCard = React.memo(function PublishReviewCard({
  repoFullName,
  baseBranch,
  workBranch,
  hasWriteAccess,
  running,
  isPendingInterrupt,
  localChangedCount,
  hasLocalDiff,
  branchChangedCount,
  hasBranchDiff,
  unpushedCommitCount,
  branchCommitCount,
  existingPrNumber,
  existingPrUrl,
  prTitle,
  reviseFeedback,
  gitActionLoading,
  refreshingDiff,
  gitActionError,
  onPrTitleChange,
  onReviseFeedbackChange,
  onDirectGitAction,
  onResumeInterrupt,
  onRefreshDiff,
}: PublishReviewCardProps) {
  const isUpdatingExistingPr = Boolean(existingPrNumber);
  const hasUnpushed = unpushedCommitCount > 0;
  const hasActionableLocalOrUnpushed = hasLocalDiff || hasUnpushed;
  const isBusy = running || gitActionLoading !== null;
  const showCommitMessageInput =
    hasLocalDiff || (!isUpdatingExistingPr && (hasUnpushed || hasBranchDiff));

  const compareUrl =
    repoFullName && baseBranch && workBranch
      ? `https://github.com/${repoFullName}/compare/${encodeURIComponent(baseBranch)}...${encodeURIComponent(workBranch)}`
      : null;

  const headerTitle = hasLocalDiff
    ? isUpdatingExistingPr
      ? `待提交变更已就绪 · 可提交并更新 PR #${existingPrNumber}`
      : "待提交变更已就绪 · 可 Commit / Push 或创建 PR"
    : hasUnpushed
      ? isUpdatingExistingPr
        ? `已有 ${unpushedCommitCount} 个本地提交待推送至 PR #${existingPrNumber}`
        : `已有 ${unpushedCommitCount} 个本地提交待推送`
      : isUpdatingExistingPr
        ? `分支变更已同步至 PR #${existingPrNumber}`
        : "分支变更已推送至远端 · 可创建 Pull Request";

  const handlePrAction = () => {
    if (isPendingInterrupt && hasLocalDiff && onResumeInterrupt) {
      onResumeInterrupt("approve_pr");
      return;
    }
    onDirectGitAction("create_pr");
  };

  return (
    <div
      className={cn(
        "flex flex-col gap-3 rounded-lg border p-3.5 transition-colors",
        hasActionableLocalOrUnpushed
          ? "border-amber-500/35 bg-amber-500/[0.06]"
          : "border-border bg-card/70"
      )}
    >
      <div className="space-y-1.5">
        <div className="flex items-start justify-between gap-2 text-sm font-semibold tracking-tight text-foreground">
          <span className="flex min-w-0 items-center gap-2">
            {hasActionableLocalOrUnpushed ? (
              <GitPullRequest className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
            ) : (
              <CheckCircle2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
            )}
            <span className="leading-snug">{headerTitle}</span>
          </span>

          <div className="flex shrink-0 items-center gap-1.5">
            {existingPrUrl && existingPrNumber ? (
              <a
                href={existingPrUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-xs font-normal text-muted-foreground underline-offset-4 hover:bg-muted hover:text-foreground hover:underline"
              >
                PR #{existingPrNumber}
                <ExternalLink className="size-3" />
              </a>
            ) : compareUrl && branchCommitCount > 0 && !hasUnpushed ? (
              <a
                href={compareUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-xs font-normal text-muted-foreground underline-offset-4 hover:bg-muted hover:text-foreground hover:underline"
              >
                GitHub 对比
                <ExternalLink className="size-3" />
              </a>
            ) : null}

            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={isBusy || refreshingDiff}
              onClick={onRefreshDiff}
              title="从云端沙箱刷新最新 Diff 状态"
              aria-label="刷新 Diff 状态"
              className="size-6 text-muted-foreground hover:text-foreground"
            >
              <RefreshCw
                className={cn("size-3.5", refreshingDiff && "animate-spin")}
              />
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1 truncate">
            <GitBranch className="size-3 shrink-0" />
            <span className="truncate">
              {repoFullName} ({workBranch} → {baseBranch})
            </span>
          </span>
          {localChangedCount > 0 ? (
            <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] text-amber-800 dark:text-amber-300">
              {localChangedCount} 待提交
            </span>
          ) : null}
          {unpushedCommitCount > 0 ? (
            <span className="rounded bg-sky-500/15 px-1.5 py-0.5 text-[11px] text-sky-700 dark:text-sky-300">
              {unpushedCommitCount} 提交待推送
            </span>
          ) : null}
          {branchCommitCount > 0 ? (
            <span className="rounded bg-secondary px-1.5 py-0.5 text-[11px] text-foreground/80">
              分支共 {branchCommitCount} commits · {branchChangedCount} 文件
            </span>
          ) : null}
        </div>
      </div>

      {showCommitMessageInput ? (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              {hasLocalDiff
                ? isUpdatingExistingPr
                  ? "Commit Message（Angular 规范，可手动修改）"
                  : "Commit Message / PR 标题（Angular 规范，可手动修改）"
                : "PR 标题（基于当前分支创建 Pull Request）"}
            </span>
          </div>
          <Input
            type="text"
            value={prTitle}
            disabled={isBusy}
            onChange={(e) => onPrTitleChange(e.target.value)}
            placeholder="feat(scope): 简述本次改动..."
            className="h-9 bg-background font-mono text-[13px] shadow-none"
          />
        </div>
      ) : null}

      {!hasWriteAccess ? (
        <div className="text-xs text-muted-foreground">
          提示：当前仓库未获得 GitHub App
          写权限授权，请先授权后再推送分支或创建 PR；仍可本地 Commit 或复制下方
          Diff。
        </div>
      ) : null}

      {gitActionError ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-rose-500/40 bg-rose-500/10 px-2.5 py-2 text-xs text-rose-600 dark:text-rose-400"
        >
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
          <span className="leading-relaxed">{gitActionError}</span>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        {hasLocalDiff ? (
          <>
            <Button
              type="button"
              size="sm"
              disabled={isBusy || !hasWriteAccess}
              onClick={() => onDirectGitAction("commit_and_push")}
              className="h-8 gap-1.5 text-xs font-medium shadow-none"
            >
              {gitActionLoading === "commit_and_push" ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <CloudUpload className="size-3.5" />
              )}
              {isUpdatingExistingPr
                ? `Commit & Push（更新 PR #${existingPrNumber}）`
                : "Commit & Push"}
            </Button>

            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isBusy}
              onClick={() => onDirectGitAction("commit")}
              className="h-8 gap-1.5 border-border bg-background text-xs font-medium text-foreground shadow-none hover:bg-accent hover:text-accent-foreground"
            >
              {gitActionLoading === "commit" ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <GitCommitHorizontal className="size-3.5" />
              )}
              仅本地 Commit
            </Button>

            {!isUpdatingExistingPr ? (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={isBusy || !hasWriteAccess}
                onClick={handlePrAction}
                className="h-8 gap-1.5 text-xs font-medium shadow-none"
              >
                {gitActionLoading === "create_pr" ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <GitPullRequest className="size-3.5" />
                )}
                推送并创建 PR
              </Button>
            ) : null}
          </>
        ) : hasUnpushed ? (
          <>
            <Button
              type="button"
              size="sm"
              disabled={isBusy || !hasWriteAccess}
              onClick={() => onDirectGitAction("commit_and_push")}
              className="h-8 gap-1.5 text-xs font-medium shadow-none"
            >
              {gitActionLoading === "commit_and_push" ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <CloudUpload className="size-3.5" />
              )}
              {isUpdatingExistingPr
                ? `推送至 PR #${existingPrNumber}`
                : "Push 到远端分支"}
            </Button>

            {!isUpdatingExistingPr ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isBusy || !hasWriteAccess}
                onClick={handlePrAction}
                className="h-8 gap-1.5 border-border bg-background text-xs font-medium text-foreground shadow-none hover:bg-accent hover:text-accent-foreground"
              >
                {gitActionLoading === "create_pr" ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <GitPullRequest className="size-3.5" />
                )}
                推送并创建 PR
              </Button>
            ) : null}
          </>
        ) : hasBranchDiff && !isUpdatingExistingPr ? (
          <Button
            type="button"
            size="sm"
            disabled={isBusy || !hasWriteAccess}
            onClick={handlePrAction}
            className="h-8 gap-1.5 text-xs font-medium shadow-none"
          >
            {gitActionLoading === "create_pr" ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <GitPullRequest className="size-3.5" />
            )}
            创建 Pull Request
          </Button>
        ) : null}

        {isPendingInterrupt && onResumeInterrupt ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={isBusy}
            onClick={() => onResumeInterrupt("finish")}
            className="h-8 text-xs font-medium text-muted-foreground shadow-none hover:text-foreground"
          >
            稍后处理
          </Button>
        ) : null}
      </div>

      {isPendingInterrupt && onResumeInterrupt ? (
        <div className="flex gap-2 border-t border-border/80 pt-2.5">
          <Input
            type="text"
            value={reviseFeedback}
            disabled={isBusy}
            onChange={(e) => onReviseFeedbackChange(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.nativeEvent.isComposing &&
                !isBusy &&
                reviseFeedback.trim()
              ) {
                e.preventDefault();
                onResumeInterrupt("revise");
              }
            }}
            placeholder="或输入修改意见，让 Agent 在当前沙箱继续修改..."
            className="h-8 flex-1 bg-background text-xs shadow-none"
          />
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={isBusy || !reviseFeedback.trim()}
            onClick={() => onResumeInterrupt("revise")}
            className="h-8 shrink-0 px-3 text-xs font-medium shadow-none"
          >
            继续修改
          </Button>
        </div>
      ) : null}
    </div>
  );
});
