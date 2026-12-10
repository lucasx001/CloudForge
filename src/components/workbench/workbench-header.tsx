"use client";

import { useParams } from "next/navigation";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  Lock,
  Menu,
  Moon,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Server,
  Sun,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SessionStatusPill } from "@/components/workbench/session-status-badge";
import { cn } from "@/lib/utils";
import {
  getPrBadgeVisualMeta,
  resolveActiveSessionStatusMeta,
} from "@/lib/workbench/session-status";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

export interface WorkbenchHeaderProps {
  running?: boolean;
  hasError?: boolean;
}

export const WorkbenchHeader = React.memo(function WorkbenchHeader({
  running = false,
  hasError = false,
}: WorkbenchHeaderProps) {
  const storeApi = useWorkbenchStoreApi();
  const params = useParams<{ threadId?: string }>();
  const routeThreadId =
    typeof params?.threadId === "string" && params.threadId
      ? decodeURIComponent(params.threadId)
      : null;
  const [isDark, setIsDark] = useState(false);

  useEffect(() => {
    setIsDark(document.documentElement.classList.contains("dark"));
  }, []);

  const {
    storeThreadId,
    storeRepoFullName,
    storeBaseBranch,
    storeSandboxMeta,
    storePrNumber,
    storePrUrl,
    storePrState,
    sessionInitStatus,
    pendingInterrupt,
    sessions,
    changedFileCount,
    hasPendingInterrupt,
    diffPanelOpen,
    desktopSidebarCollapsed,
  } = useWorkbenchStore(
    useShallow((s) => ({
      storeThreadId: s.threadId,
      storeRepoFullName: s.activeRepoFullName,
      storeBaseBranch: s.activeBaseBranch,
      storeSandboxMeta: s.sandboxMeta,
      storePrNumber: s.activePrNumber,
      storePrUrl: s.activePrUrl,
      storePrState: s.activePrState,
      sessionInitStatus: s.sessionInitStatus,
      pendingInterrupt: s.pendingInterrupt,
      sessions: s.sessions,
      changedFileCount: s.changedFiles.length,
      hasPendingInterrupt: s.pendingInterrupt?.kind === "publish_pr",
      diffPanelOpen: s.diffPanelOpen,
      desktopSidebarCollapsed: s.desktopSidebarCollapsed,
    }))
  );

  // SSR 首屏直达 `/conversations/[threadId]` 时，先从服务端注入的 sessions 列表兜底读取标题与状态，避免先闪「工作区」
  const effectiveThreadId = storeThreadId ?? routeThreadId;
  const routeFallbackSession = useMemo(
    () =>
      effectiveThreadId && storeThreadId !== effectiveThreadId
        ? (sessions.find((item) => item.id === effectiveThreadId) ?? null)
        : null,
    [effectiveThreadId, sessions, storeThreadId]
  );

  const threadId = effectiveThreadId;
  const activeRepoFullName =
    storeThreadId === effectiveThreadId
      ? storeRepoFullName
      : (routeFallbackSession?.repoFullName ?? null);
  const activeBaseBranch =
    storeThreadId === effectiveThreadId
      ? storeBaseBranch
      : (routeFallbackSession?.baseBranch ?? null);
  const sandboxMeta =
    storeThreadId === effectiveThreadId
      ? storeSandboxMeta
      : routeFallbackSession?.sandboxId && routeFallbackSession.workBranch
        ? {
            sandboxId: routeFallbackSession.sandboxId,
            repoFullName: routeFallbackSession.repoFullName,
            baseBranch: routeFallbackSession.baseBranch || "main",
            workBranch: routeFallbackSession.workBranch,
          }
        : null;
  const activePrNumber =
    storeThreadId === effectiveThreadId
      ? storePrNumber
      : (routeFallbackSession?.prNumber ?? null);
  const activePrUrl =
    storeThreadId === effectiveThreadId
      ? storePrUrl
      : (routeFallbackSession?.prUrl ?? null);
  const activePrState =
    storeThreadId === effectiveThreadId
      ? storePrState
      : (routeFallbackSession?.prState ?? null);
  const activeSessionStatus = useMemo(
    () =>
      sessions.find((item) => item.id === effectiveThreadId)?.status ?? null,
    [effectiveThreadId, sessions]
  );

  const activeStatusMeta = useMemo(
    () =>
      resolveActiveSessionStatusMeta({
        running,
        hasError,
        sessionInitStatus,
        pendingInterrupt,
        activePrState,
        activePrNumber,
        activeSessionStatus,
        hasSandbox: Boolean(sandboxMeta),
      }),
    [
      activePrNumber,
      activePrState,
      activeSessionStatus,
      hasError,
      pendingInterrupt,
      running,
      sandboxMeta,
      sessionInitStatus,
    ]
  );

  const prBadgeMeta = useMemo(
    () =>
      activePrNumber
        ? getPrBadgeVisualMeta(activePrState, activePrNumber)
        : null,
    [activePrNumber, activePrState]
  );

  const handleOpenSidebar = useCallback(() => {
    storeApi.getState().setSidebarOpen(true);
  }, [storeApi]);

  const handleExpandDesktopSidebar = useCallback(() => {
    storeApi.getState().setDesktopSidebarCollapsed(false);
    try {
      window.localStorage.setItem("cloudforge.sidebarCollapsed", "0");
    } catch {
      // ignore storage errors
    }
  }, [storeApi]);

  const handleToggleDiffPanel = useCallback(() => {
    const store = storeApi.getState();
    store.setDiffPanelOpen(!store.diffPanelOpen);
  }, [storeApi]);

  const handleToggleTheme = useCallback(() => {
    const root = document.documentElement;
    const nextDark = !root.classList.contains("dark");
    root.classList.toggle("dark", nextDark);
    setIsDark(nextDark);
  }, []);

  return (
    <header className="flex h-14 shrink-0 items-center justify-between gap-3 bg-background px-4">
      <div className="flex min-w-0 items-center gap-2.5">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={handleOpenSidebar}
          className="text-muted-foreground hover:text-foreground lg:hidden"
          aria-label="打开侧边栏"
        >
          <Menu className="size-4" />
        </Button>

        {desktopSidebarCollapsed ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={handleExpandDesktopSidebar}
            title="展开侧边栏"
            aria-label="展开侧边栏"
            className="hidden text-muted-foreground hover:text-foreground lg:inline-flex"
          >
            <PanelLeftOpen className="size-4" />
          </Button>
        ) : null}

        {threadId && activeRepoFullName ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <div className="flex min-w-0 items-center gap-1.5 font-mono text-sm font-medium text-foreground">
              <FolderGit2 className="size-4 shrink-0 text-muted-foreground" />
              <span className="truncate">{activeRepoFullName}</span>
            </div>

            {/* 与左侧 Sidebar 同源的会话状态胶囊（当不是纯 PR 状态时避免与下方 PR 链接重复） */}
            {!(
              prBadgeMeta &&
              (activeStatusMeta.key === "pr_open" ||
                activeStatusMeta.key === "pr_merged" ||
                activeStatusMeta.key === "pr_closed")
            ) ? (
              <SessionStatusPill meta={activeStatusMeta} showLock />
            ) : null}

            {sandboxMeta ? (
              <>
                <Badge
                  variant="outline"
                  className="hidden gap-1 rounded-md border-border bg-secondary/50 px-2 py-0.5 font-mono text-xs font-normal text-muted-foreground xl:inline-flex"
                >
                  <GitBranch className="size-3.5" />
                  {sandboxMeta.baseBranch} → {sandboxMeta.workBranch}
                </Badge>
                <Badge
                  variant="outline"
                  className="hidden gap-1.5 rounded-md border-border bg-secondary/50 px-2 py-0.5 font-mono text-xs font-normal text-foreground sm:inline-flex"
                >
                  <Server className="size-3.5 text-muted-foreground" />
                  E2B · {sandboxMeta.sandboxId.slice(0, 8)}
                </Badge>
              </>
            ) : activeBaseBranch ? (
              <Badge
                variant="outline"
                className="hidden gap-1 rounded-md border-border bg-secondary/50 px-2 py-0.5 font-mono text-xs font-normal text-muted-foreground sm:inline-flex"
              >
                <GitBranch className="size-3.5" />
                {activeBaseBranch}
              </Badge>
            ) : null}

            {prBadgeMeta && activePrUrl ? (
              <a
                href={activePrUrl}
                target="_blank"
                rel="noreferrer"
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-xs font-medium transition-colors",
                  prBadgeMeta.className
                )}
              >
                {prBadgeMeta.state === "merged" ? (
                  <GitMerge
                    className={cn("size-3.5", prBadgeMeta.iconClassName)}
                  />
                ) : prBadgeMeta.state === "closed" ? (
                  <GitPullRequestClosed
                    className={cn("size-3.5", prBadgeMeta.iconClassName)}
                  />
                ) : (
                  <GitPullRequest
                    className={cn("size-3.5", prBadgeMeta.iconClassName)}
                  />
                )}
                <span>{prBadgeMeta.label}</span>
                {prBadgeMeta.state === "merged" ? (
                  <Lock className="size-3 opacity-80" />
                ) : null}
                <ExternalLink className="size-3 opacity-70" />
              </a>
            ) : null}
          </div>
        ) : (
          <div className="truncate text-sm font-medium tracking-wide text-muted-foreground">
            工作区
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {threadId ? (
          <Button
            type="button"
            variant={diffPanelOpen ? "secondary" : "outline"}
            size="sm"
            onClick={handleToggleDiffPanel}
            title={diffPanelOpen ? "收起 Diff 审阅面板" : "展开 Diff 审阅面板"}
            className={cn(
              "h-8 gap-1.5 border-border text-[13px] font-medium shadow-none",
              hasPendingInterrupt &&
                !diffPanelOpen &&
                "border-amber-500/60 bg-amber-500/15 text-amber-900 hover:bg-amber-500/25 dark:text-amber-200"
            )}
          >
            {diffPanelOpen ? (
              <PanelRightClose className="size-4" />
            ) : (
              <PanelRightOpen className="size-4" />
            )}
            <span>变更审阅</span>
            {changedFileCount > 0 ? (
              <span
                className={cn(
                  "ml-0.5 inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-sm px-1 font-mono text-[11px]",
                  hasPendingInterrupt && !diffPanelOpen
                    ? "bg-amber-500/25 text-amber-950 dark:text-amber-100"
                    : "bg-secondary text-foreground"
                )}
              >
                {changedFileCount}
              </span>
            ) : null}
          </Button>
        ) : null}

        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={handleToggleTheme}
          title={isDark ? "切换浅色主题" : "切换深色主题"}
          aria-label={isDark ? "切换浅色主题" : "切换深色主题"}
          className="size-8 text-muted-foreground hover:text-foreground"
        >
          {isDark ? <Sun className="size-4" /> : <Moon className="size-4" />}
        </Button>
      </div>
    </header>
  );
});
