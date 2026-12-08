"use client";

import React, { useCallback } from "react";
import {
  AlertCircle,
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  Loader2,
  LogOut,
  PanelLeftClose,
  Plus,
  Settings,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { Button } from "@/components/ui/button";
import { GitHubMark } from "@/components/workbench/github-mark";
import { cn } from "@/lib/utils";
import { openGitHubInstallFlow } from "@/lib/workbench/github-popup";
import type { SessionItem } from "@/stores/types";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

export interface WorkbenchSidebarProps {
  onSelectSession: (sessionId: string) => void;
  onDeleteSession: (sessionId: string) => void;
}

function renderSessionStatusBadge(session: SessionItem) {
  if (session.status === "initializing" || session.status === "cloning") {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
        <Loader2 className="size-2.5 animate-spin text-foreground" />
        {session.status === "cloning" ? "克隆仓库中" : "初始化沙箱"}
      </span>
    );
  }
  if (session.status === "running" || session.activeRunId) {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] text-foreground">
        <span className="size-1.5 animate-pulse rounded-full bg-foreground" />
        后台运行中
      </span>
    );
  }
  if (session.status === "awaiting_clarification") {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] text-foreground">
        <span className="size-1.5 rounded-full border border-foreground bg-transparent" />
        待回答问题
      </span>
    );
  }
  if (session.status === "awaiting_plan_review") {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] text-foreground">
        <span className="size-1.5 rounded-full border border-foreground bg-transparent" />
        待审阅规划
      </span>
    );
  }
  if (session.status === "awaiting_approval") {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] text-foreground">
        <span className="size-1.5 rounded-full border border-foreground bg-transparent" />
        待审阅 Diff
      </span>
    );
  }
  if (session.status === "pr_merged" && session.prNumber) {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
        <GitMerge className="size-2.5" />
        PR #{session.prNumber} · 已合并
      </span>
    );
  }
  if (session.status === "pr_closed" && session.prNumber) {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
        <GitPullRequestClosed className="size-2.5" />
        PR #{session.prNumber} · 已关闭
      </span>
    );
  }
  if (
    (session.status === "pr_open" || session.status === "pr_created") &&
    session.prNumber
  ) {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] text-foreground">
        <GitPullRequest className="size-2.5" />
        PR #{session.prNumber} · 进行中
      </span>
    );
  }
  if (session.status === "failed") {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] text-destructive">
        <AlertCircle className="size-2.5" />
        沙箱异常
      </span>
    );
  }
  if (session.sandboxId) {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
        <span className="size-1.5 rounded-full bg-foreground/80" />
        E2B 就绪
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground/70">
      <span className="size-1.5 rounded-full bg-muted-foreground/40" />
      已结束
    </span>
  );
}

export const WorkbenchSidebar = React.memo(function WorkbenchSidebar({
  onSelectSession,
  onDeleteSession,
}: WorkbenchSidebarProps) {
  const storeApi = useWorkbenchStoreApi();
  const {
    authState,
    authLoaded,
    showSetupGuide,
    authorizedRepoCount,
    sessions,
    loadingSessions,
    activeThreadId,
    deletingSessionIds,
    sidebarOpen,
    desktopSidebarCollapsed,
  } = useWorkbenchStore(
    useShallow((s) => ({
      authState: s.authState,
      authLoaded: s.authLoaded,
      showSetupGuide: s.showSetupGuide,
      authorizedRepoCount: s.authorizedRepos.length,
      sessions: s.sessions,
      loadingSessions: s.loadingSessions,
      activeThreadId: s.threadId,
      deletingSessionIds: s.deletingSessionIds,
      sidebarOpen: s.sidebarOpen,
      desktopSidebarCollapsed: s.desktopSidebarCollapsed,
    }))
  );

  const handleOpenNewSession = useCallback(() => {
    const store = storeApi.getState();
    store.setSidebarOpen(false);
    store.setNewSessionDialogOpen(true);
  }, [storeApi]);

  const handleCloseSidebar = useCallback(() => {
    storeApi.getState().setSidebarOpen(false);
  }, [storeApi]);

  const handleCollapseDesktopSidebar = useCallback(() => {
    storeApi.getState().setDesktopSidebarCollapsed(true);
    try {
      window.localStorage.setItem("cloudforge.sidebarCollapsed", "1");
    } catch {
      // ignore storage errors
    }
  }, [storeApi]);

  const handleLogout = useCallback(() => {
    void storeApi.getState().logout();
  }, [storeApi]);

  const handleToggleSetupGuide = useCallback(() => {
    storeApi.getState().toggleSetupGuide();
  }, [storeApi]);

  const hasUser = Boolean(authState?.user);

  const sidebarContent = (
    <aside className="flex h-full w-[272px] shrink-0 flex-col border-r border-border bg-background lg:w-[var(--sidebar-width,272px)] lg:border-r-0">
      {/* Brand Header */}
      <div className="flex h-13 items-center justify-between border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex size-6 shrink-0 items-center justify-center rounded-md border border-border bg-secondary text-foreground">
            <Terminal className="size-3.5" />
          </div>
          <div className="flex min-w-0 items-baseline gap-1.5">
            <span className="truncate text-sm font-semibold tracking-tight text-foreground">
              CloudForge
            </span>
            <span className="font-mono text-[10px] tracking-wider text-muted-foreground uppercase">
              Agent
            </span>
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={handleCollapseDesktopSidebar}
          title="收起侧边栏"
          aria-label="收起侧边栏"
          className="hidden shrink-0 text-muted-foreground hover:text-foreground lg:inline-flex"
        >
          <PanelLeftClose className="size-4" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={handleCloseSidebar}
          className="shrink-0 text-muted-foreground hover:text-foreground lg:hidden"
          aria-label="收起侧边栏"
        >
          <X className="size-4" />
        </Button>
      </div>

      {/* New Session Button */}
      <div className="p-3">
        <Button
          type="button"
          onClick={handleOpenNewSession}
          className="h-9 w-full justify-start gap-2 rounded-md text-xs font-medium shadow-none"
        >
          <Plus className="size-3.5" />
          新建会话
        </Button>
      </div>

      {/* Session List */}
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex items-center justify-between px-4 pb-2 text-[11px] font-medium tracking-wide text-muted-foreground">
          <span>会话 ({sessions.length})</span>
          {loadingSessions ? (
            <Loader2 className="size-3 animate-spin text-muted-foreground" />
          ) : null}
        </div>

        <div className="flex-1 space-y-1 overflow-y-auto px-2 pb-3">
          {!authLoaded ? (
            <div className="flex items-center gap-2 px-2.5 py-4 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              正在加载...
            </div>
          ) : !hasUser ? (
            <div className="mx-1 rounded-md border border-dashed border-border p-3 text-xs leading-relaxed text-muted-foreground">
              登录 GitHub 并授权仓库后，即可在此创建独立的 E2B 云端编码会话。
            </div>
          ) : authorizedRepoCount === 0 && sessions.length === 0 ? (
            <div className="mx-1 rounded-md border border-dashed border-border p-3 text-xs leading-relaxed text-muted-foreground">
              尚未检测到已授权仓库。请先前往 GitHub 选择允许访问的仓库。
            </div>
          ) : sessions.length === 0 ? (
            <div className="mx-1 rounded-md border border-dashed border-border p-3 text-xs leading-relaxed text-muted-foreground">
              暂无会话。点击上方「新建会话」选择仓库并初始化 E2B 沙箱。
            </div>
          ) : (
            sessions.map((session) => {
              const isActive = session.id === activeThreadId;
              const isDeleting = Boolean(deletingSessionIds[session.id]);
              const displayTitle =
                session.taskPrompt && session.taskPrompt !== "新会话"
                  ? session.taskPrompt
                  : `${session.repoFullName} 新会话`;

              return (
                <div
                  key={session.id}
                  className={cn(
                    "group relative flex items-start gap-2 rounded-md border px-2.5 py-2 transition-colors [content-visibility:auto] [contain-intrinsic-size:0_64px]",
                    isActive
                      ? "border-border bg-secondary text-foreground"
                      : "border-transparent bg-transparent text-muted-foreground hover:bg-secondary/50 hover:text-foreground"
                  )}
                >
                  <button
                    type="button"
                    disabled={isDeleting}
                    onClick={() => onSelectSession(session.id)}
                    className="min-w-0 flex-1 cursor-pointer text-left disabled:cursor-wait"
                  >
                    <div className="truncate pr-6 text-xs font-medium text-foreground">
                      {displayTitle}
                    </div>
                    <div className="mt-1 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                      <FolderGit2 className="size-3 shrink-0" />
                      <span className="truncate font-mono">
                        {session.repoFullName}
                      </span>
                    </div>
                    <div className="mt-1.5 flex items-center justify-between gap-2">
                      {renderSessionStatusBadge(session)}
                      {session.workBranch ? (
                        <span className="inline-flex max-w-[110px] items-center gap-0.5 truncate font-mono text-[10px] text-muted-foreground/80">
                          <GitBranch className="size-2.5 shrink-0" />
                          <span className="truncate">{session.workBranch}</span>
                        </span>
                      ) : null}
                    </div>
                  </button>

                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={isDeleting}
                    title="删除会话并销毁对应的 E2B 沙箱"
                    aria-label="删除会话并销毁对应的 E2B 沙箱"
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteSession(session.id);
                    }}
                    className={cn(
                      "absolute top-2 right-1.5 size-6 text-muted-foreground hover:bg-accent hover:text-foreground",
                      isActive || isDeleting
                        ? "opacity-100"
                        : "opacity-0 group-hover:opacity-100 focus:opacity-100"
                    )}
                  >
                    {isDeleting ? (
                      <Loader2 className="size-3 animate-spin" />
                    ) : (
                      <Trash2 className="size-3" />
                    )}
                  </Button>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Bottom GitHub Auth Footer */}
      <div className="border-t border-border p-3">
        {authState?.user ? (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                {authState.user.avatarUrl ? (
                  <img
                    src={authState.user.avatarUrl}
                    alt={authState.user.login}
                    width={24}
                    height={24}
                    className="size-6 shrink-0 rounded-full border border-border grayscale"
                  />
                ) : null}
                <div className="min-w-0">
                  <div className="truncate text-xs font-medium text-foreground">
                    @{authState.user.login}
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    已授权 {authorizedRepoCount} 个仓库
                  </div>
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={handleLogout}
                title="退出登录"
                aria-label="退出登录"
                className="text-muted-foreground hover:text-foreground"
              >
                <LogOut className="size-3.5" />
              </Button>
            </div>

            {authState.installUrl ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => openGitHubInstallFlow(authState.installUrl!)}
                className="h-7 w-full justify-center gap-1.5 border-border bg-transparent text-[11px] font-medium text-muted-foreground shadow-none hover:bg-accent hover:text-foreground"
              >
                <span>
                  {authorizedRepoCount > 0 ? "管理授权仓库" : "选择授权仓库"}
                </span>
                <ExternalLink className="size-3" />
              </Button>
            ) : null}
          </div>
        ) : authState?.configured ? (
          <Button
            asChild
            size="sm"
            className="h-9 w-full gap-2 text-xs font-medium shadow-none"
          >
            <a href="/api/auth/github/login">
              <GitHubMark className="size-3.5" />
              使用 GitHub 登录并授权
            </a>
          </Button>
        ) : authLoaded ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleToggleSetupGuide}
            className="h-8 w-full gap-1.5 border-border bg-transparent text-xs font-medium text-muted-foreground shadow-none hover:bg-accent hover:text-foreground"
          >
            <Settings className="size-3.5" />
            {showSetupGuide ? "收起配置指引" : "配置 Neon / GitHub App"}
          </Button>
        ) : null}
      </div>
    </aside>
  );

  return (
    <>
      {!desktopSidebarCollapsed ? (
        <div className="hidden h-full shrink-0 lg:block">{sidebarContent}</div>
      ) : null}

      {sidebarOpen ? (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/70 backdrop-blur-[1px]"
            onClick={handleCloseSidebar}
          />
          <div className="relative z-10 h-full">{sidebarContent}</div>
        </div>
      ) : null}
    </>
  );
});
