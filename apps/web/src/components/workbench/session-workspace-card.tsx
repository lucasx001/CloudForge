"use client";

import type { RepoContextSummary } from "@cloudforge/repo-context";
import {
  AlertCircle,
  Ban,
  BookOpen,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  CloudUpload,
  Database,
  FileDiff,
  Folder,
  Gauge,
  GitBranch,
  Loader2,
  Plus,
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
import {
  formatSubagentDuration,
  getSubagentRoleMeta,
} from "@/components/workbench/subagent-card";
import type { ContextStatusData, SubagentCardData } from "@/lib/chat/types";
import type { ChangedFileEntry } from "@cloudforge/sandbox/types";
import { cn } from "@/lib/utils";
import {
  type SessionUsageSummary,
  formatCacheHitRate,
  formatCompactTokens,
  formatExactTokens,
  formatMetricDuration,
  formatTokensPerSec,
} from "@/lib/workbench/usage-format";
import type { SandboxMeta, SessionItem } from "@/stores/types";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

const EMPTY_SUBAGENTS_MAP: Record<string, SubagentCardData> = {};
const DEFAULT_VISIBLE_SUBAGENTS = 5;

function formatCompactSubagentTime(card: SubagentCardData): string {
  if (card.status === "running") return "运行中";
  if (card.status === "queued") return "排队中";
  if (!card.durationMs || card.durationMs < 1000) return "<1s";
  const seconds = Math.round(card.durationMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  if (mins >= 1) return `${mins}m`;
  return formatSubagentDuration(card.durationMs);
}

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
  fallbackBranchChangedFiles?: ChangedFileEntry[];
  fallbackBranchDiffText?: string;
  fallbackUnpushedCommitCount?: number;
  fallbackRepoContext?: RepoContextSummary | null;
  fallbackContextStatus?: ContextStatusData | null;
  sessionUsage?: SessionUsageSummary | null;
}

export const SessionWorkspaceCard = React.memo(function SessionWorkspaceCard({
  threadId,
  running,
  fallbackSession = null,
  fallbackSandboxMeta = null,
  fallbackChangedFiles,
  fallbackDiffText,
  fallbackBranchChangedFiles,
  fallbackBranchDiffText,
  fallbackUnpushedCommitCount,
  fallbackRepoContext = null,
  fallbackContextStatus = null,
  sessionUsage = null,
}: SessionWorkspaceCardProps) {
  const storeApi = useWorkbenchStoreApi();
  const [collapsed, setCollapsed] = useState(false);
  const [metricsExpanded, setMetricsExpanded] = useState(false);
  const [repoContextExpanded, setRepoContextExpanded] = useState(false);
  const [subagentsExpanded, setSubagentsExpanded] = useState(true);
  const [showAllSubagents, setShowAllSubagents] = useState(false);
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
    storeBranchChangedFiles,
    storeBranchDiffText,
    storeUnpushedCommitCount,
    storeRepoContext,
    storeContextStatus,
    subagentsMap,
    inspectedSubagentId,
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
      storeBranchChangedFiles: s.branchChangedFiles,
      storeBranchDiffText: s.branchDiffText,
      storeUnpushedCommitCount: s.unpushedCommitCount,
      storeRepoContext: s.repoContextByThread[threadId] ?? null,
      storeContextStatus: s.contextStatusByThread[threadId] ?? null,
      subagentsMap: s.subagentsByThread[threadId] ?? EMPTY_SUBAGENTS_MAP,
      inspectedSubagentId: s.inspectedSubagentIdByThread[threadId] ?? null,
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
  const rawBranchChangedFiles = isCurrentThread
    ? storeBranchChangedFiles
    : (fallbackBranchChangedFiles ?? []);
  const rawBranchDiffText = isCurrentThread
    ? storeBranchDiffText
    : (fallbackBranchDiffText ?? "");
  const unpushedCommitCount = isCurrentThread
    ? storeUnpushedCommitCount
    : (fallbackUnpushedCommitCount ?? 0);

  const branchChangedFiles =
    rawBranchChangedFiles.length > 0 || rawBranchDiffText.trim()
      ? rawBranchChangedFiles
      : changedFiles;
  const branchDiffText =
    rawBranchDiffText.trim() || rawBranchChangedFiles.length > 0
      ? rawBranchDiffText
      : diffText;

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
    () => countUnifiedDiffLineStats(branchDiffText),
    [branchDiffText]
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

  const subagentList = useMemo(
    () => Object.values(subagentsMap).reverse(),
    [subagentsMap]
  );
  const runningSubagentCount = useMemo(
    () =>
      subagentList.filter(
        (item) => item.status === "running" || item.status === "queued"
      ).length,
    [subagentList]
  );
  const visibleSubagents = useMemo(
    () =>
      showAllSubagents
        ? subagentList
        : subagentList.slice(0, DEFAULT_VISIBLE_SUBAGENTS),
    [showAllSubagents, subagentList]
  );
  const hiddenSubagentCount = Math.max(
    0,
    subagentList.length - visibleSubagents.length
  );

  const handleInspectSubagent = useCallback(
    (card: SubagentCardData) => {
      storeApi.getState().openSubagentInspector(card.subagentId, card, threadId);
    },
    [storeApi, threadId]
  );

  const repoContext = storeRepoContext ?? fallbackRepoContext ?? null;
  const contextStatus = storeContextStatus ?? fallbackContextStatus ?? null;
  const contextPercent =
    contextStatus && contextStatus.contextWindow > 0
      ? Math.min(
          100,
          Math.round(
            (contextStatus.contextTokens / contextStatus.contextWindow) * 100
          )
        )
      : null;
  const hasRepoContext = Boolean(
    repoContext &&
      (repoContext.rootInstructions.length > 0 ||
        repoContext.nestedInstructionCount > 0 ||
        repoContext.pathScopedRuleCount > 0 ||
        repoContext.skills.length > 0)
  );
  const loadedSkillSet = useMemo(
    () => new Set(repoContext?.loadedSkills ?? []),
    [repoContext?.loadedSkills]
  );
  const totalRuleCount = repoContext
    ? repoContext.rootInstructions.length +
      repoContext.nestedInstructionCount +
      repoContext.pathScopedRuleCount
    : 0;
  const scopedRuleCount = repoContext
    ? repoContext.nestedInstructionCount + repoContext.pathScopedRuleCount
    : 0;
  const repoContextSummaryLabel = useMemo(() => {
    if (!repoContext) return "";
    const parts: string[] = [];
    if (totalRuleCount > 0) {
      parts.push(`${totalRuleCount} 份规则`);
    }
    if (repoContext.skills.length > 0) {
      parts.push(`${repoContext.skills.length} 个 Skill`);
    }
    return parts.join(" · ");
  }, [repoContext, totalRuleCount]);

  const handleInsertSkill = useCallback(
    (skillName: string, userInvocable: boolean) => {
      if (!userInvocable || isPrLocked) return;
      const token = `$${skillName}`;
      const current = storeApi.getState().inputText;
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const tokenPattern = new RegExp(`(^|\\s)${escaped}(?=\\s|$)`);
      if (!tokenPattern.test(current)) {
        const next = current.trim()
          ? `${current.trimEnd()} ${token} `
          : `${token} `;
        storeApi.getState().setInputText(next);
      }
      storeApi.getState().pushToast({
        kind: "info",
        text: `已插入 $${skillName}，发送消息即可优先加载该 Skill`,
      });
    },
    [isPrLocked, storeApi]
  );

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
    branchChangedFiles.length > 0 ||
    diffStats.additions > 0 ||
    diffStats.deletions > 0;
  const pendingCommitBadge =
    changedFiles.length > 0
      ? `${changedFiles.length} 待提交`
      : unpushedCommitCount > 0
        ? `${unpushedCommitCount} 待推送`
        : null;

  const filesPanelOpen = rightPanelTab === "files";
  const diffPanelOpen = rightPanelTab === "diff";

  const sessionSpeedLabel = formatTokensPerSec(sessionUsage?.outputTokensPerSec);
  const sessionCacheLabel = formatCacheHitRate(sessionUsage?.cacheHitRate);
  const sessionTtftLabel = formatMetricDuration(sessionUsage?.ttftMs);
  const sessionGenDurationLabel = formatMetricDuration(
    sessionUsage?.generationDurationMs
  );
  const sessionCachePercent =
    sessionUsage?.cacheHitRate !== undefined
      ? Math.min(100, Math.max(0, Math.round(sessionUsage.cacheHitRate * 1000) / 10))
      : null;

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
                  +{diffStats.additions.toLocaleString("en-US")}
                </span>
                <span className="text-rose-600 dark:text-rose-400">
                  -{diffStats.deletions.toLocaleString("en-US")}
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
                  {pendingCommitBadge ? (
                    <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 font-mono text-[11px] text-amber-800 dark:text-amber-300">
                      {pendingCommitBadge}
                    </span>
                  ) : null}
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
                        +{diffStats.additions.toLocaleString("en-US")}
                      </span>
                      <span className="font-medium text-rose-600 dark:text-rose-400">
                        -{diffStats.deletions.toLocaleString("en-US")}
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

            {sessionUsage ? (
              <div className="border-t border-border/60 py-2">
                <div className="px-2">
                  <button
                    type="button"
                    onClick={() => setMetricsExpanded((prev) => !prev)}
                    aria-expanded={metricsExpanded}
                    title="展开或收起会话 Token 速率与缓存命中统计"
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-muted/70"
                  >
                    <Gauge className="size-[18px] shrink-0 text-sky-500 dark:text-sky-400" />
                    <span className="flex min-w-0 flex-1 items-center gap-2 truncate font-mono text-sm tabular-nums">
                      {sessionSpeedLabel ? (
                        <span className="shrink-0 font-medium text-foreground">
                          {sessionSpeedLabel}
                        </span>
                      ) : (
                        <span className="shrink-0 font-sans text-[15px] font-medium text-foreground">
                          用量统计
                        </span>
                      )}
                      {sessionCacheLabel ? (
                        <span
                          className={cn(
                            "shrink-0 rounded-full px-2 py-0.5 text-xs font-medium",
                            (sessionUsage.cacheHitRate ?? 0) >= 0.7
                              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                              : "bg-muted text-muted-foreground"
                          )}
                        >
                          缓存 {sessionCacheLabel}
                        </span>
                      ) : null}
                    </span>
                    {metricsExpanded ? (
                      <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                    )}
                  </button>
                </div>

                {metricsExpanded ? (
                  <div className="mt-1.5 space-y-3 px-3.5 pb-1.5 text-[13px]">
                    {contextStatus && contextPercent !== null ? (
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between font-mono text-[13px] tabular-nums">
                          <span className="text-muted-foreground">
                            上下文窗口
                            {contextStatus.compactionCount > 0
                              ? ` · 已压 ${contextStatus.compactionCount} 次`
                              : ""}
                          </span>
                          <span
                            className={cn(
                              "font-semibold",
                              contextPercent >= 80
                                ? "text-rose-600 dark:text-rose-400"
                                : contextPercent >= 65
                                  ? "text-amber-600 dark:text-amber-400"
                                  : "text-foreground"
                            )}
                          >
                            {contextPercent}%
                          </span>
                        </div>
                        <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                          <div
                            className={cn(
                              "h-full rounded-full transition-[width] duration-300",
                              contextPercent >= 80
                                ? "bg-rose-500"
                                : contextPercent >= 65
                                  ? "bg-amber-500"
                                  : "bg-sky-500"
                            )}
                            style={{ width: `${contextPercent}%` }}
                          />
                        </div>
                        <div className="flex items-center justify-between font-mono text-xs text-muted-foreground tabular-nums">
                          <span>
                            当前 {formatCompactTokens(contextStatus.contextTokens)}
                          </span>
                          <span>
                            上限 {formatCompactTokens(contextStatus.contextWindow)}
                          </span>
                        </div>
                      </div>
                    ) : null}

                    {sessionCachePercent !== null ? (
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between font-mono text-[13px] tabular-nums">
                          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                            <Database className="size-3.5" />
                            Prompt 缓存命中
                          </span>
                          <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                            {sessionCacheLabel}
                          </span>
                        </div>
                        <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full rounded-full bg-emerald-500 transition-[width] duration-300"
                            style={{ width: `${sessionCachePercent}%` }}
                          />
                        </div>
                        <div className="flex items-center justify-between font-mono text-xs text-muted-foreground tabular-nums">
                          <span>
                            命中 {formatCompactTokens(sessionUsage.cachedInputTokens)}
                          </span>
                          <span>
                            未命中 {formatCompactTokens(sessionUsage.cacheMissInputTokens)}
                          </span>
                        </div>
                      </div>
                    ) : null}

                    <div className="grid grid-cols-2 gap-x-2.5 gap-y-1.5 rounded-lg bg-muted/40 px-3 py-2.5 font-mono text-[13px] tabular-nums">
                      <span className="text-muted-foreground">平均速率</span>
                      <span className="text-right font-medium text-foreground">
                        {sessionSpeedLabel ?? "—"}
                      </span>

                      {sessionTtftLabel ? (
                        <>
                          <span className="text-muted-foreground">平均首字</span>
                          <span className="text-right text-foreground/90">
                            {sessionTtftLabel}
                          </span>
                        </>
                      ) : null}

                      {sessionGenDurationLabel ? (
                        <>
                          <span className="text-muted-foreground">纯解码耗时</span>
                          <span className="text-right text-foreground/90">
                            {sessionGenDurationLabel}
                          </span>
                        </>
                      ) : null}

                      <span className="text-muted-foreground">输入 / 输出</span>
                      <span className="text-right text-foreground/90">
                        {formatCompactTokens(sessionUsage.inputTokens)} /{" "}
                        {formatCompactTokens(sessionUsage.outputTokens)}
                      </span>

                      <span className="text-muted-foreground">会话总计</span>
                      <span
                        title={`${formatExactTokens(sessionUsage.totalTokens)} tokens`}
                        className="text-right font-medium text-foreground"
                      >
                        {formatCompactTokens(sessionUsage.totalTokens)} tok
                        {sessionUsage.llmCallCount > 0
                          ? ` · ${sessionUsage.llmCallCount}次`
                          : ""}
                      </span>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {subagentList.length > 0 ? (
              <div className="border-t border-border/60 py-2">
                <div className="px-2">
                  <button
                    type="button"
                    onClick={() => setSubagentsExpanded((prev) => !prev)}
                    aria-expanded={subagentsExpanded}
                    title="展开或收起子代理执行列表"
                    className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-muted/70"
                  >
                    <Bot className="size-[18px] shrink-0 text-muted-foreground" />
                    <span className="flex min-w-0 flex-1 items-baseline gap-1.5 truncate">
                      <span className="shrink-0 font-medium">子代理</span>
                      <span className="truncate text-[12px] text-muted-foreground">
                        {subagentList.length} 个
                      </span>
                    </span>
                    {runningSubagentCount > 0 ? (
                      <span className="shrink-0 rounded-full bg-cyan-500/15 px-1.5 py-0.5 text-[11px] font-medium text-cyan-700 dark:text-cyan-300">
                        {runningSubagentCount} 运行中
                      </span>
                    ) : null}
                    {subagentsExpanded ? (
                      <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                    )}
                  </button>
                </div>

                {subagentsExpanded ? (
                  <div className="mt-0.5 max-h-60 space-y-0.5 overflow-y-auto px-2">
                    {visibleSubagents.map((item) => {
                      const roleMeta = getSubagentRoleMeta(item.role);
                      const RoleIcon = roleMeta.icon;
                      const isActive =
                        rightPanelTab === "subagent" &&
                        inspectedSubagentId === item.subagentId;
                      return (
                        <button
                          key={item.subagentId}
                          type="button"
                          onClick={() => handleInspectSubagent(item)}
                          title={[
                            `[${roleMeta.label}] ${item.title}`,
                            item.model,
                            item.durationMs > 0
                              ? formatSubagentDuration(item.durationMs)
                              : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                          className={cn(
                            "flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors hover:bg-muted/70",
                            isActive && "bg-muted/85 text-foreground"
                          )}
                        >
                          <span className="flex size-5 shrink-0 items-center justify-center rounded-md border border-border/70 bg-background/70">
                            {item.status === "running" ? (
                              <Loader2 className="size-3.5 animate-spin text-cyan-500" />
                            ) : item.status === "queued" ? (
                              <Clock className="size-3.5 text-muted-foreground" />
                            ) : item.status === "failed" ? (
                              <AlertCircle className="size-3.5 text-rose-500" />
                            ) : item.status === "aborted" ? (
                              <Ban className="size-3.5 text-amber-500" />
                            ) : (
                              <RoleIcon className="size-3.5 text-foreground/80" />
                            )}
                          </span>
                          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
                            {item.title}
                          </span>
                          <span
                            className={cn(
                              "shrink-0 font-mono text-xs tabular-nums",
                              item.status === "running"
                                ? "text-cyan-600 dark:text-cyan-400"
                                : "text-muted-foreground"
                            )}
                          >
                            {formatCompactSubagentTime(item)}
                          </span>
                        </button>
                      );
                    })}

                    {hiddenSubagentCount > 0 ? (
                      <button
                        type="button"
                        onClick={() => setShowAllSubagents(true)}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                      >
                        <Plus className="size-3.5 shrink-0" />
                        <span>展开更多 {hiddenSubagentCount} 个</span>
                      </button>
                    ) : showAllSubagents &&
                      subagentList.length > DEFAULT_VISIBLE_SUBAGENTS ? (
                      <button
                        type="button"
                        onClick={() => setShowAllSubagents(false)}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
                      >
                        <ChevronUp className="size-3.5 shrink-0" />
                        <span>收起部分子代理</span>
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {hasRepoContext && repoContext ? (
              <div className="border-t border-border/60 py-2">
                <div className="px-2">
                  <button
                    type="button"
                    onClick={() => setRepoContextExpanded((prev) => !prev)}
                    aria-expanded={repoContextExpanded}
                    title="展开或收起仓库规范与可用 Skills"
                    className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-muted/70"
                  >
                    <BookOpen className="size-[18px] shrink-0 text-muted-foreground" />
                    <span className="flex min-w-0 flex-1 items-baseline gap-1.5 truncate">
                      <span className="shrink-0 font-medium">仓库规范</span>
                      <span className="truncate text-[12px] text-muted-foreground">
                        {repoContextSummaryLabel}
                      </span>
                    </span>
                    {repoContext.loadedSkills.length > 0 ? (
                      <span className="shrink-0 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                        {repoContext.loadedSkills.length} 已加载
                      </span>
                    ) : null}
                    {repoContextExpanded ? (
                      <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
                    )}
                  </button>
                </div>

                {repoContextExpanded ? (
                  <div className="mt-1 max-h-56 space-y-2.5 overflow-y-auto px-3 pb-1 text-xs">
                    {repoContext.rootInstructions.length > 0 ||
                    scopedRuleCount > 0 ? (
                      <div className="space-y-1">
                        {repoContext.rootInstructions.map((doc) => (
                          <div
                            key={doc.path}
                            className="flex items-center justify-between gap-2 rounded-md bg-muted/40 px-2 py-1"
                          >
                            <span className="min-w-0 truncate font-mono text-[11px] text-foreground/90">
                              {doc.path}
                            </span>
                            {doc.truncated ? (
                              <span className="shrink-0 text-[10px] text-muted-foreground">
                                (截断)
                              </span>
                            ) : null}
                          </div>
                        ))}
                        {scopedRuleCount > 0 ? (
                          <p className="px-1 text-[11px] text-muted-foreground">
                            另发现 {scopedRuleCount} 份目录级/路径级按需规范
                          </p>
                        ) : null}
                      </div>
                    ) : null}

                    {repoContext.skills.length > 0 ? (
                      <div className="space-y-1">
                        <p className="px-1 text-[11px] font-medium text-muted-foreground">
                          Skills（点击插入输入框）
                        </p>
                        {repoContext.skills.map((skill) => {
                          const isLoaded = loadedSkillSet.has(skill.name);
                          const canInsert =
                            skill.userInvocable !== false && !isPrLocked;
                          return (
                            <button
                              key={`${skill.source}:${skill.skillFile}`}
                              type="button"
                              disabled={!canInsert}
                              onClick={() =>
                                handleInsertSkill(
                                  skill.name,
                                  skill.userInvocable !== false
                                )
                              }
                              title={skill.description || skill.skillFile}
                              className={cn(
                                "flex w-full items-center gap-1.5 rounded-md border border-border/60 bg-background/60 px-2 py-1.5 text-left transition-colors",
                                canInsert
                                  ? "cursor-pointer hover:border-border hover:bg-muted/70"
                                  : "cursor-not-allowed opacity-60"
                              )}
                            >
                              <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                                {skill.name}
                              </span>
                              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                                .{skill.source}
                              </span>
                              {isLoaded ? (
                                <span className="shrink-0 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                                  已加载
                                </span>
                              ) : null}
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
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
        unpushedCommitCount={unpushedCommitCount}
      />
    </>
  );
});
