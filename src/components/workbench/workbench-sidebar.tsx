"use client";

import React, { useCallback, useMemo } from "react";
import {
  ExternalLink,
  FolderGit2,
  GitBranch,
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
import { SessionStatusPill } from "@/components/workbench/session-status-badge";
import { cn } from "@/lib/utils";
import { openGitHubInstallFlow } from "@/lib/workbench/github-popup";
import {
  resolveActiveSessionStatusMeta,
  resolveSessionListStatusMeta,
} from "@/lib/workbench/session-status";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

export interface WorkbenchSidebarProps {
  running?: boolean;
  hasError?: boolean;
  onSelectSession: (sessionId: string) => void;
  onDeleteSession: (sessionId: string) => void;
}

export const WorkbenchSidebar = React.memo(function WorkbenchSidebar({
  running = false,
  hasError = false,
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
    sessionInitStatus,
    pendingInterrupt,
    activePrState,
    activePrNumber,
    hasSandbox,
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
      sessionInitStatus: s.sessionInitStatus,
      pendingInterrupt: s.pendingInterrupt,
      activePrState: s.activePrState,
      activePrNumber: s.activePrNumber,
      hasSandbox: Boolean(s.sandboxMeta),
      deletingSessionIds: s.deletingSessionIds,
      sidebarOpen: s.sidebarOpen,
      desktopSidebarCollapsed: s.desktopSidebarCollapsed,
    }))
  );

  const activeSessionStatus = useMemo(
    () => sessions.find((item) => item.id === activeThreadId)?.status ?? null,
    [activeThreadId, sessions]
  );

  // 当前激活会话与右侧详情页 Header / StatusBar 共享同一份状态推导，保证左右 100% 一致
  const activeStatusMeta = useMemo(
    () =>
      activeThreadId
        ? resolveActiveSessionStatusMeta({
            running,
            hasError,
            sessionInitStatus,
            pendingInterrupt,
            activePrState,
            activePrNumber,
            activeSessionStatus,
            hasSandbox,
          })
        : null,
    [
      activePrNumber,
      activePrState,
      activeSessionStatus,
      activeThreadId,
      hasError,
      hasSandbox,
      pendingInterrupt,
      running,
      sessionInitStatus,
    ]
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
    <aside className="flex h-full w-[296px] shrink-0 flex-col border-r border-border bg-background lg:w-[var(--sidebar-width,296px)] lg:border-r-0">
      {/* Brand Header */}
      <div className="flex h-14 items-center justify-between border-b border-border px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-secondary text-foreground">
            <Terminal className="size-4" />
          </div>
          <div className="flex min-w-0 items-baseline gap-1.5">
            <span className="truncate text-[15px] font-semibold tracking-tight text-foreground">
              CloudForge
            </span>
            <span className="font-mono text-[11px] tracking-wider text-muted-foreground uppercase">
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
          className="h-10 w-full justify-start gap-2 rounded-md text-sm font-medium shadow-none"
        >
          <Plus className="size-4" />
          新建会话
        </Button>
      </div>

      {/* Session List */}
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex items-center justify-between px-4 pb-2 text-xs font-medium tracking-wide text-muted-foreground">
          <span>会话 ({sessions.length})</span>
          {loadingSessions ? (
            <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
          ) : null}
        </div>

        <div className="flex-1 space-y-1.5 overflow-y-auto px-2 pb-3">
          {!authLoaded ? (
            <div className="flex items-center gap-2 px-2.5 py-4 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              正在加载...
            </div>
          ) : !hasUser ? (
            <div className="mx-1 rounded-md border border-dashed border-border p-3 text-[13px] leading-relaxed text-muted-foreground">
              登录 GitHub 并授权仓库后，即可在此创建独立的 E2B 云端编码会话。
            </div>
          ) : authorizedRepoCount === 0 && sessions.length === 0 ? (
            <div className="mx-1 rounded-md border border-dashed border-border p-3 text-[13px] leading-relaxed text-muted-foreground">
              尚未检测到已授权仓库。请先前往 GitHub 选择允许访问的仓库。
            </div>
          ) : sessions.length === 0 ? (
            <div className="mx-1 rounded-md border border-dashed border-border p-3 text-[13px] leading-relaxed text-muted-foreground">
              暂无会话。点击上方「新建会话」选择仓库并初始化 E2B 沙箱。
            </div>
          ) : (
            sessions.map((session) => {
              const isActive = session.id === activeThreadId;
              const isDeleting = Boolean(deletingSessionIds[session.id]);
              const statusMeta =
                isActive && activeStatusMeta
                  ? activeStatusMeta
                  : resolveSessionListStatusMeta(session);
              const displayTitle =
                session.taskPrompt && session.taskPrompt !== "新会话"
                  ? session.taskPrompt
                  : `${session.repoFullName} 新会话`;

              return (
                <div
                  key={session.id}
                  className={cn(
                    "group relative flex items-start gap-2 overflow-hidden rounded-lg border px-3 py-2.5 transition-colors [content-visibility:auto] [contain-intrinsic-size:0_76px]",
                    isActive
                      ? "border-border bg-secondary text-foreground"
                      : "border-transparent bg-transparent text-muted-foreground hover:bg-secondary/50 hover:text-foreground"
                  )}
                >
                  {/* 方案 A：对活跃 / 待办 / 异常任务展示左侧 2px 语义竖条 */}
                  {statusMeta.accentBarClassName ? (
                    <span
                      aria-hidden="true"
                      className={cn(
                        "pointer-events-none absolute inset-y-1.5 left-0 w-0.5 rounded-r-full",
                        statusMeta.accentBarClassName
                      )}
                    />
                  ) : null}

                  <button
                    type="button"
                    disabled={isDeleting}
                    onClick={() => onSelectSession(session.id)}
                    className="min-w-0 flex-1 cursor-pointer text-left disabled:cursor-wait"
                  >
                    <div
                      className={cn(
                        "truncate pr-6 text-sm font-medium",
                        statusMeta.isArchived
                          ? "text-foreground/75"
                          : "text-foreground"
                      )}
                    >
                      {displayTitle}
                    </div>
                    <div className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                      <FolderGit2 className="size-3.5 shrink-0" />
                      <span className="truncate font-mono">
                        {session.repoFullName}
                      </span>
                    </div>
                    <div className="mt-2 flex items-center justify-between gap-2">
                      <SessionStatusPill meta={statusMeta} compact />
                      {session.workBranch ? (
                        <span className="inline-flex max-w-[116px] items-center gap-1 truncate font-mono text-[11px] text-muted-foreground/80">
                          <GitBranch className="size-3 shrink-0" />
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
                      "absolute top-2.5 right-2 size-6 text-muted-foreground hover:bg-accent hover:text-foreground",
                      isActive || isDeleting
                        ? "opacity-100"
                        : "opacity-0 group-hover:opacity-100 focus:opacity-100"
                    )}
                  >
                    {isDeleting ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <Trash2 className="size-3.5" />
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
          <div className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2.5">
                {authState.user.avatarUrl ? (
                  <img
                    src={authState.user.avatarUrl}
                    alt={authState.user.login}
                    width={28}
                    height={28}
                    className="size-7 shrink-0 rounded-full border border-border grayscale"
                  />
                ) : null}
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium text-foreground">
                    @{authState.user.login}
                  </div>
                  <div className="text-xs text-muted-foreground">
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
                <LogOut className="size-4" />
              </Button>
            </div>

            {authState.installUrl ? (
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => openGitHubInstallFlow(authState.installUrl!)}
                className="h-8 w-full justify-center gap-1.5 border-border bg-transparent text-xs font-medium text-muted-foreground shadow-none hover:bg-accent hover:text-foreground"
              >
                <span>
                  {authorizedRepoCount > 0 ? "管理授权仓库" : "选择授权仓库"}
                </span>
                <ExternalLink className="size-3.5" />
              </Button>
            ) : null}
          </div>
        ) : authState?.configured ? (
          <Button
            asChild
            size="sm"
            className="h-9 w-full gap-2 text-sm font-medium shadow-none"
          >
            <a href="/api/auth/github/login">
              <GitHubMark className="size-4" />
              使用 GitHub 登录并授权
            </a>
          </Button>
        ) : authLoaded ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleToggleSetupGuide}
            className="h-9 w-full gap-1.5 border-border bg-transparent text-sm font-medium text-muted-foreground shadow-none hover:bg-accent hover:text-foreground"
          >
            <Settings className="size-4" />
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
