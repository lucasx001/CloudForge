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
  THEME_STORAGE_KEY,
  applyThemeMode,
  readStoredTheme,
} from "@/lib/workbench/theme";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

export interface WorkbenchHeaderProps {
  activeBindThreadId?: string | null;
  running?: boolean;
  hasError?: boolean;
}

export const WorkbenchHeader = React.memo(function WorkbenchHeader({
  activeBindThreadId = null,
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
    const stored = readStoredTheme();
    if (stored) {
      applyThemeMode(stored, { persist: false });
      setIsDark(stored === "dark");
    } else {
      setIsDark(document.documentElement.classList.contains("dark"));
    }

    const handleStorage = (event: StorageEvent) => {
      if (event.key !== THEME_STORAGE_KEY) return;
      if (event.newValue === "dark" || event.newValue === "light") {
        applyThemeMode(event.newValue, { persist: false });
        setIsDark(event.newValue === "dark");
      }
    };
    window.addEventListener("storage", handleStorage);
    return () => {
      window.removeEventListener("storage", handleStorage);
    };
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
      desktopSidebarCollapsed: s.desktopSidebarCollapsed,
    }))
  );

  // 优先以当前绑定的 `activeBindThreadId` / `routeThreadId` 为准，避免切换或新建会话首帧误读上一个会话的状态
  const effectiveThreadId = activeBindThreadId ?? routeThreadId ?? storeThreadId;
  const isStoreSynced = Boolean(
    effectiveThreadId && storeThreadId === effectiveThreadId
  );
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
  const activeSession = useMemo(
    () => sessions.find((item) => item.id === effectiveThreadId) ?? null,
    [effectiveThreadId, sessions]
  );
  const activeSessionStatus = activeSession?.status ?? null;
  const activeTaskPrompt = activeSession?.taskPrompt ?? null;

  const activeStatusMeta = useMemo(
    () =>
      resolveActiveSessionStatusMeta({
        running: Boolean(
          running &&
            effectiveThreadId &&
            activeBindThreadId === effectiveThreadId
        ),
        hasError: Boolean(
          hasError &&
            effectiveThreadId &&
            activeBindThreadId === effectiveThreadId
        ),
        sessionInitStatus: isStoreSynced ? sessionInitStatus : "ready",
        pendingInterrupt: isStoreSynced ? pendingInterrupt : null,
        activePrState,
        activePrNumber,
        activeSessionStatus,
        activeTaskPrompt,
        hasSandbox: Boolean(sandboxMeta),
      }),
    [
      activeBindThreadId,
      activePrNumber,
      activePrState,
      activeSessionStatus,
      activeTaskPrompt,
      effectiveThreadId,
      hasError,
      isStoreSynced,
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

  const handleToggleTheme = useCallback(() => {
    const nextDark = !document.documentElement.classList.contains("dark");
    applyThemeMode(nextDark ? "dark" : "light", { persist: true });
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
