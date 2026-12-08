"use client";

import React, { useCallback, useState } from "react";
import {
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  Loader2,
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
import { cn } from "@/lib/utils";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

export const WorkbenchHeader = React.memo(function WorkbenchHeader() {
  const storeApi = useWorkbenchStoreApi();
  const [isDark, setIsDark] = useState(true);

  const {
    threadId,
    activeRepoFullName,
    activeBaseBranch,
    sandboxMeta,
    activePrNumber,
    activePrUrl,
    activePrState,
    sessionInitStatus,
    activeModel,
    changedFileCount,
    hasPendingInterrupt,
    diffPanelOpen,
    desktopSidebarCollapsed,
  } = useWorkbenchStore(
    useShallow((s) => ({
      threadId: s.threadId,
      activeRepoFullName: s.activeRepoFullName,
      activeBaseBranch: s.activeBaseBranch,
      sandboxMeta: s.sandboxMeta,
      activePrNumber: s.activePrNumber,
      activePrUrl: s.activePrUrl,
      activePrState: s.activePrState,
      sessionInitStatus: s.sessionInitStatus,
      activeModel: s.activeModel,
      changedFileCount: s.changedFiles.length,
      hasPendingInterrupt: s.pendingInterrupt?.kind === "publish_pr",
      diffPanelOpen: s.diffPanelOpen,
      desktopSidebarCollapsed: s.desktopSidebarCollapsed,
    }))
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

  const isInitializing =
    sessionInitStatus === "initializing" || sessionInitStatus === "cloning";

  return (
    <header className="flex h-13 shrink-0 items-center justify-between gap-3 border-b border-border bg-background px-4">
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
            <div className="flex min-w-0 items-center gap-1.5 font-mono text-xs font-medium text-foreground">
              <FolderGit2 className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{activeRepoFullName}</span>
            </div>

            {sandboxMeta ? (
              <>
                <Badge
                  variant="outline"
                  className="hidden gap-1 rounded-md border-border bg-secondary/50 px-2 py-0.5 font-mono text-[11px] font-normal text-muted-foreground sm:inline-flex"
                >
                  <GitBranch className="size-3" />
                  {sandboxMeta.baseBranch} → {sandboxMeta.workBranch}
                </Badge>
                <Badge
                  variant="outline"
                  className="gap-1.5 rounded-md border-border bg-secondary/50 px-2 py-0.5 font-mono text-[11px] font-normal text-foreground"
                >
                  <Server className="size-3 text-muted-foreground" />
                  E2B · {sandboxMeta.sandboxId.slice(0, 8)}
                </Badge>
              </>
            ) : isInitializing ? (
              <Badge
                variant="outline"
                className="gap-1.5 rounded-md border-border bg-secondary/50 px-2 py-0.5 text-[11px] font-normal text-muted-foreground"
              >
                <Loader2 className="size-3 animate-spin text-foreground" />
                {sessionInitStatus === "cloning"
                  ? "克隆仓库中..."
                  : "初始化 E2B 沙箱..."}
              </Badge>
            ) : activeBaseBranch ? (
              <Badge
                variant="outline"
                className="hidden gap-1 rounded-md border-border bg-secondary/50 px-2 py-0.5 font-mono text-[11px] font-normal text-muted-foreground sm:inline-flex"
              >
                <GitBranch className="size-3" />
                {activeBaseBranch}
              </Badge>
            ) : null}

            {activePrNumber && activePrUrl ? (
              <a
                href={activePrUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded-md border border-border bg-secondary/50 px-2 py-0.5 font-mono text-[11px] font-normal text-foreground transition-colors hover:bg-accent"
              >
                {activePrState === "merged" ? (
                  <GitMerge className="size-3 text-muted-foreground" />
                ) : activePrState === "closed" ? (
                  <GitPullRequestClosed className="size-3 text-muted-foreground" />
                ) : (
                  <GitPullRequest className="size-3 text-foreground" />
                )}
                <span>
                  PR #{activePrNumber}
                  {activePrState === "merged"
                    ? " · 已合并"
                    : activePrState === "closed"
                      ? " · 已关闭"
                      : ""}
                </span>
                <ExternalLink className="size-2.5 text-muted-foreground" />
              </a>
            ) : null}
          </div>
        ) : (
          <div className="truncate text-xs font-medium tracking-wide text-muted-foreground">
            工作区
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <Badge
          variant="outline"
          className="hidden rounded-md border-border bg-transparent px-2 py-0.5 font-mono text-[11px] font-normal text-muted-foreground sm:inline-flex"
        >
          {activeModel}
        </Badge>

        {threadId ? (
          <Button
            type="button"
            variant={diffPanelOpen ? "secondary" : "outline"}
            size="sm"
            onClick={handleToggleDiffPanel}
            title={diffPanelOpen ? "收起 Diff 审阅面板" : "展开 Diff 审阅面板"}
            className={cn(
              "h-8 gap-1.5 border-border text-xs font-medium shadow-none",
              hasPendingInterrupt &&
                !diffPanelOpen &&
                "border-foreground bg-primary text-primary-foreground hover:bg-primary/90"
            )}
          >
            {diffPanelOpen ? (
              <PanelRightClose className="size-3.5" />
            ) : (
              <PanelRightOpen className="size-3.5" />
            )}
            <span>变更审阅</span>
            {changedFileCount > 0 ? (
              <span
                className={cn(
                  "ml-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-sm px-1 font-mono text-[10px]",
                  hasPendingInterrupt && !diffPanelOpen
                    ? "bg-primary-foreground/15 text-primary-foreground"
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
          {isDark ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
        </Button>
      </div>
    </header>
  );
});
