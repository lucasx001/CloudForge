"use client";

import {
  Check,
  ChevronRight,
  ChevronUp,
  CloudUpload,
  FileDiff,
  Folder,
  GitBranch,
  Loader2,
  Server,
} from "lucide-react";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { CommitPushDialog } from "@/components/workbench/commit-push-dialog";
import type { ChangedFileEntry } from "@/lib/sandbox/types";
import { cn } from "@/lib/utils";
import type { SandboxMeta, SessionItem } from "@/stores/types";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

function countUnifiedDiffLineStats(diff: string): {
  additions: number;
  deletions: number;
} {
  if (!diff.trim()) return { additions: 0, deletions: 0 };
  let additions = 0;
  let deletions = 0;
  let inHunk = false;

  const lines = diff.split(/\r?\n/);
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) {
      additions += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      deletions += 1;
    }
  }

  return { additions, deletions };
}

export interface SessionWorkspaceCardProps {
  threadId: string;
  running: boolean;
  fallbackSession?: SessionItem | null;
  fallbackSandboxMeta?: SandboxMeta | null;
  fallbackChangedFiles?: ChangedFileEntry[];
  fallbackDiffText?: string;
}

export const SessionWorkspaceCard = React.memo(function SessionWorkspaceCard({
  threadId,
  running,
  fallbackSession = null,
  fallbackSandboxMeta = null,
  fallbackChangedFiles,
  fallbackDiffText,
}: SessionWorkspaceCardProps) {
  const storeApi = useWorkbenchStoreApi();
  const [collapsed, setCollapsed] = useState(false);
  const [commitDialogOpen, setCommitDialogOpen] = useState(false);
  const [copiedField, setCopiedField] = useState<"sandbox" | "branch" | null>(
    null
  );
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const {
    isCurrentThread,
    storeRepoFullName,
    storeBaseBranch,
    storeSandboxMeta,
    storePrState,
    storePrNumber,
    storeChangedFiles,
    storeDiffText,
    sessionInitStatus,
    rightPanelTab,
  } = useWorkbenchStore(
    useShallow((s) => ({
      isCurrentThread: s.threadId === threadId,
      storeRepoFullName: s.activeRepoFullName,
      storeBaseBranch: s.activeBaseBranch,
      storeSandboxMeta: s.sandboxMeta,
      storePrState: s.activePrState,
      storePrNumber: s.activePrNumber,
      storeChangedFiles: s.changedFiles,
      storeDiffText: s.diffText,
      sessionInitStatus: s.sessionInitStatus,
      rightPanelTab: s.rightPanelTabByThread[threadId] ?? null,
    }))
  );

  const repoFullName = isCurrentThread
    ? storeRepoFullName || fallbackSession?.repoFullName || null
    : (fallbackSession?.repoFullName ?? null);

  const sandboxMeta = isCurrentThread
    ? storeSandboxMeta || fallbackSandboxMeta
    : (fallbackSandboxMeta ??
      (fallbackSession?.sandboxId && fallbackSession.workBranch
        ? {
            sandboxId: fallbackSession.sandboxId,
            repoFullName: fallbackSession.repoFullName,
            baseBranch: fallbackSession.baseBranch || "main",
            workBranch: fallbackSession.workBranch,
          }
        : null));

  const prState = isCurrentThread
    ? storePrState
    : (fallbackSession?.prState ?? null);
  const prNumber = isCurrentThread
    ? storePrNumber
    : (fallbackSession?.prNumber ?? null);

  const changedFiles = isCurrentThread
    ? storeChangedFiles
    : (fallbackChangedFiles ?? []);
  const diffText = isCurrentThread ? storeDiffText : (fallbackDiffText ?? "");

  const isInitializing =
    isCurrentThread &&
    (sessionInitStatus === "initializing" || sessionInitStatus === "cloning");

  const baseBranch =
    sandboxMeta?.baseBranch ||
    (isCurrentThread ? storeBaseBranch : fallbackSession?.baseBranch) ||
    "main";
  const workBranch =
    sandboxMeta?.workBranch || fallbackSession?.workBranch || baseBranch;

  const isPrLocked = prState === "merged" || prState === "closed";
  const hasSandbox = Boolean(sandboxMeta?.sandboxId) && !isPrLocked;

  const diffStats = useMemo(
    () => countUnifiedDiffLineStats(diffText),
    [diffText]
  );

  const handleCopyText = useCallback(
    async (field: "sandbox" | "branch", value: string) => {
      if (!value) return;
      try {
        await navigator.clipboard.writeText(value);
        setCopiedField(field);
        if (copyTimerRef.current !== null) {
          clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedField(null);
        }, 1600);
      } catch {
        // ignore clipboard errors
      }
    },
    []
  );

  const canAccessWorkspace = !isPrLocked && !isInitializing;

  const handleOpenFiles = useCallback(() => {
    if (!canAccessWorkspace) {
      storeApi.getState().pushToast({
        kind: "info",
        text: isPrLocked
          ? "该会话关联的 PR 已结束，云端沙箱已销毁。"
          : "云端沙箱正在初始化克隆仓库，请稍候完成后再浏览文件。",
      });
      return;
    }
    storeApi.getState().toggleRightPanelTab("files", threadId);
  }, [canAccessWorkspace, isPrLocked, storeApi, threadId]);

  const handleOpenCommitPush = useCallback(() => {
    if (running) {
      storeApi.getState().pushToast({
        kind: "info",
        text: "Agent 正在执行任务中，请等待完成后再手动 Commit & Push。",
      });
      return;
    }
    if (isPrLocked) {
      if (prState === "closed") {
        storeApi.getState().setClosedPrDialogOpen(true);
      } else {
        storeApi.getState().pushToast({
          kind: "info",
          text: prNumber
            ? `PR #${prNumber} 已合并，禁止继续推送修改。`
            : "该会话关联的 PR 已合并，禁止继续推送修改。",
        });
      }
      return;
    }
    if (isInitializing) {
      storeApi.getState().pushToast({
        kind: "info",
        text: "云端沙箱正在初始化中，请稍候完成后再执行 Commit & Push。",
      });
      return;
    }
    setCommitDialogOpen(true);
  }, [isInitializing, isPrLocked, prNumber, prState, running, storeApi]);

  const handleOpenDiffPanel = useCallback(() => {
    storeApi.getState().toggleRightPanelTab("diff", threadId);
  }, [storeApi, threadId]);

  const sandboxLabel = isInitializing
    ? "沙箱初始化中..."
    : prState === "merged"
      ? "沙箱已销毁 (已合并)"
      : prState === "closed"
        ? "沙箱已销毁 (已关闭)"
        : sandboxMeta?.sandboxId
          ? `E2B · ${sandboxMeta.sandboxId.slice(0, 8)}`
          : "沙箱未激活";

  const repoShortName = repoFullName
    ? repoFullName.split("/").pop() || repoFullName
    : "仓库文件";

  const hasChanges =
    changedFiles.length > 0 ||
    diffStats.additions > 0 ||
    diffStats.deletions > 0;

  const filesPanelOpen = rightPanelTab === "files";
  const diffPanelOpen = rightPanelTab === "diff";

  return (
    <>
      <div className="pointer-events-none absolute top-3 right-4 z-20 flex flex-col items-end">
        {collapsed ? (
          <button
            type="button"
            onClick={() => setCollapsed(false)}
            title="展开工作区快捷卡片"
            className="pointer-events-auto inline-flex cursor-pointer items-center gap-2.5 rounded-full border border-border/80 bg-card/95 px-3.5 py-2 text-sm font-medium text-foreground shadow-sm backdrop-blur-md transition-colors hover:bg-muted/80"
          >
            <span
              className={cn(
                "size-2.5 rounded-full",
                hasSandbox
                  ? "bg-emerald-500"
                  : isInitializing
                    ? "animate-pulse bg-amber-500"
                    : "bg-muted-foreground/50"
              )}
            />
            <span className="font-mono text-sm">{workBranch}</span>
            {hasChanges ? (
              <span className="flex items-center gap-1.5 font-mono text-[13px] tabular-nums">
                <span className="text-emerald-600 dark:text-emerald-400">
                  +{diffStats.additions.toLocaleString()}
                </span>
                <span className="text-rose-600 dark:text-rose-400">
                  -{diffStats.deletions.toLocaleString()}
                </span>
              </span>
            ) : null}
          </button>
        ) : (
          <div className="pointer-events-auto w-76 overflow-hidden rounded-2xl border border-border/85 bg-card/95 text-[15px] text-foreground shadow-[0_6px_24px_-8px_rgba(0,0,0,0.12)] backdrop-blur-md dark:shadow-[0_8px_28px_-8px_rgba(0,0,0,0.5)]">
            {/* 上半区：Sandbox 信息 + 仓库文件 */}
            <div className="py-2">
              {/* 1. Sandbox 信息 */}
              <div className="flex items-center justify-between gap-1 px-2">
                <button
                  type="button"
                  onClick={() => {
                    if (sandboxMeta?.sandboxId) {
                      void handleCopyText("sandbox", sandboxMeta.sandboxId);
                    }
                  }}
                  title={
                    sandboxMeta?.sandboxId
                      ? `点击复制 Sandbox ID：${sandboxMeta.sandboxId}`
                      : sandboxLabel
                  }
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-muted/70"
                >
                  {isInitializing ? (
                    <Loader2 className="size-[18px] shrink-0 animate-spin text-amber-500" />
                  ) : (
                    <Server className="size-[18px] shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {sandboxLabel}
                  </span>
                  {copiedField === "sandbox" ? (
                    <Check className="size-4 shrink-0 text-emerald-500" />
                  ) : hasSandbox ? (
                    <span
                      title="云端沙箱在线"
                      className="size-2.5 shrink-0 rounded-full bg-emerald-500"
                    />
                  ) : null}
                </button>

                <button
                  type="button"
                  onClick={() => setCollapsed(true)}
                  title="收起工作区卡片"
                  aria-label="收起工作区卡片"
                  className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                >
                  <ChevronUp className="size-4" />
                </button>
              </div>

              {/* 2. 文件信息（点击在右侧共用面板打开仓库文件树） */}
              <div className="px-2">
                <button
                  type="button"
                  onClick={handleOpenFiles}
                  className={cn(
                    "flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-muted/70",
                    filesPanelOpen && "bg-muted/80",
                    !canAccessWorkspace && "opacity-60"
                  )}
                  title={
                    repoFullName
                      ? `浏览 ${repoFullName} 完整仓库文件树`
                      : "浏览仓库文件树"
                  }
                >
                  <Folder className="size-[18px] shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {repoShortName}
                  </span>
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                </button>
              </div>
            </div>

            <div className="border-t border-border/60 py-2">
              {/* 3. 分支信息 */}
              <div className="px-2">
                <button
                  type="button"
                  onClick={() => void handleCopyText("branch", workBranch)}
                  title={`点击复制分支名：${workBranch}（基准分支：${baseBranch}）`}
                  className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-muted/70"
                >
                  <GitBranch className="size-[18px] shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate font-mono text-sm font-medium">
                    {workBranch}
                  </span>
                  {copiedField === "branch" ? (
                    <Check className="size-4 shrink-0 text-emerald-500" />
                  ) : null}
                </button>
              </div>

              {/* 4. Commit & push */}
              <div className="px-2">
                <button
                  type="button"
                  onClick={handleOpenCommitPush}
                  className={cn(
                    "flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-muted/70",
                    (!canAccessWorkspace || running) && "opacity-60"
                  )}
                  title={
                    running
                      ? "Agent 执行期间暂不可手动推送"
                      : "手动 Commit 并推送当前修改到远端分支"
                  }
                >
                  <CloudUpload className="size-[18px] shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate font-medium">
                    Commit &amp; push
                  </span>
                  <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                </button>
              </div>

              {/* 5. Changes（展示修改统计，点击在右侧共用面板展开/切换 Diff） */}
              <div className="px-2">
                <button
                  type="button"
                  onClick={handleOpenDiffPanel}
                  className={cn(
                    "flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-muted/70",
                    diffPanelOpen && "bg-muted/80"
                  )}
                  title={
                    diffPanelOpen ? "收起代码变更审阅面板" : "展开代码变更审阅面板"
                  }
                >
                  <FileDiff className="size-[18px] shrink-0 text-muted-foreground" />
                  <span className="flex min-w-0 flex-1 items-baseline gap-1.5 truncate">
                    <span className="shrink-0 font-medium">Changes</span>
                    <span className="truncate text-[13px] text-muted-foreground">
                      vs {baseBranch}
                    </span>
                  </span>
                  {hasChanges ? (
                    <span className="flex shrink-0 items-center gap-1.5 font-mono text-[13px] tabular-nums">
                      <span className="font-medium text-emerald-600 dark:text-emerald-400">
                        +{diffStats.additions.toLocaleString()}
                      </span>
                      <span className="font-medium text-rose-600 dark:text-rose-400">
                        -{diffStats.deletions.toLocaleString()}
                      </span>
                    </span>
                  ) : (
                    <span className="shrink-0 text-[13px] text-muted-foreground">
                      无变更
                    </span>
                  )}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <CommitPushDialog
        open={commitDialogOpen}
        onOpenChange={setCommitDialogOpen}
        threadId={threadId}
        repoFullName={repoFullName}
        workBranch={workBranch}
        baseBranch={baseBranch}
        changedFiles={changedFiles}
      />
    </>
  );
});
