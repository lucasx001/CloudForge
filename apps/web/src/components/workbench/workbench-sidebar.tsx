"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import React, { useCallback, useMemo } from "react";
import {
  ExternalLink,
  FolderGit2,
  GitBranch,
  Loader2,
  LogOut,
  PanelLeftClose,
  Settings,
  SquarePen,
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

interface StarParticle {
  left: string;
  top: string;
  size: number;
  color: string;
  glow: string;
  duration: string;
  delay: string;
  dx: string;
  dy: string;
}

const BRAND_STAR_PARTICLES: readonly StarParticle[] = [
  { left: "6%", top: "22%", size: 2, color: "#e0f2fe", glow: "0 0 6px #38bdf8", duration: "3.1s", delay: "0s", dx: "3px", dy: "-3px" },
  { left: "13%", top: "74%", size: 1.5, color: "#c4b5fd", glow: "0 0 4px #8b5cf6", duration: "4.2s", delay: "0.7s", dx: "-2px", dy: "-4px" },
  { left: "21%", top: "16%", size: 2.5, color: "#ffffff", glow: "0 0 7px #7dd3fc", duration: "2.8s", delay: "1.4s", dx: "2px", dy: "3px" },
  { left: "27%", top: "62%", size: 1.5, color: "#f0abfc", glow: "0 0 5px #d946ef", duration: "3.9s", delay: "0.3s", dx: "4px", dy: "-2px" },
  { left: "34%", top: "30%", size: 1.5, color: "#bae6fd", glow: "0 0 4px #38bdf8", duration: "4.6s", delay: "1.9s", dx: "-3px", dy: "-2px" },
  { left: "41%", top: "80%", size: 2, color: "#ffffff", glow: "0 0 6px #a78bfa", duration: "3.4s", delay: "0.5s", dx: "3px", dy: "-4px" },
  { left: "48%", top: "18%", size: 2, color: "#7dd3fc", glow: "0 0 7px #06b6d4", duration: "2.9s", delay: "2.1s", dx: "-2px", dy: "3px" },
  { left: "54%", top: "54%", size: 1.5, color: "#e9d5ff", glow: "0 0 4px #a855f7", duration: "4.4s", delay: "1.1s", dx: "2px", dy: "-3px" },
  { left: "60%", top: "28%", size: 2.5, color: "#ffffff", glow: "0 0 8px #38bdf8", duration: "3.2s", delay: "0.2s", dx: "-3px", dy: "-3px" },
  { left: "66%", top: "76%", size: 1.5, color: "#f5d0fe", glow: "0 0 5px #d946ef", duration: "3.7s", delay: "1.6s", dx: "4px", dy: "-2px" },
  { left: "72%", top: "20%", size: 2, color: "#bae6fd", glow: "0 0 6px #38bdf8", duration: "4.1s", delay: "0.8s", dx: "-2px", dy: "2px" },
  { left: "78%", top: "66%", size: 2.5, color: "#c4b5fd", glow: "0 0 7px #8b5cf6", duration: "2.7s", delay: "2.4s", dx: "3px", dy: "-3px" },
  { left: "84%", top: "34%", size: 1.5, color: "#ffffff", glow: "0 0 5px #7dd3fc", duration: "3.6s", delay: "1.3s", dx: "-3px", dy: "-2px" },
  { left: "89%", top: "78%", size: 2, color: "#7dd3fc", glow: "0 0 6px #06b6d4", duration: "4.5s", delay: "0.4s", dx: "2px", dy: "-4px" },
  { left: "94%", top: "24%", size: 2, color: "#f0abfc", glow: "0 0 6px #d946ef", duration: "3.3s", delay: "1.8s", dx: "-2px", dy: "3px" },
  { left: "17%", top: "46%", size: 1.5, color: "#ffffff", glow: "0 0 4px #e0f2fe", duration: "4.8s", delay: "2.6s", dx: "2px", dy: "-2px" },
  { left: "45%", top: "42%", size: 1.5, color: "#7dd3fc", glow: "0 0 5px #38bdf8", duration: "3.5s", delay: "2.9s", dx: "-3px", dy: "2px" },
  { left: "69%", top: "44%", size: 1.5, color: "#ffffff", glow: "0 0 5px #c4b5fd", duration: "4.0s", delay: "0.9s", dx: "3px", dy: "-2px" },
  { left: "81%", top: "14%", size: 1.5, color: "#e0f2fe", glow: "0 0 5px #38bdf8", duration: "3.8s", delay: "2.2s", dx: "-2px", dy: "3px" },
  { left: "92%", top: "54%", size: 1.5, color: "#c4b5fd", glow: "0 0 4px #8b5cf6", duration: "4.3s", delay: "1.5s", dx: "-3px", dy: "-3px" },
];

export interface WorkbenchSidebarProps {
  activeBindThreadId?: string | null;
  running?: boolean;
  hasError?: boolean;
  onPrefetchSession: (sessionId: string) => void;
  onPrepareSessionSwitch: (sessionId: string) => void;
  onDeleteSession: (sessionId: string) => void;
  onLogout: () => void;
}

export const WorkbenchSidebar = React.memo(function WorkbenchSidebar({
  activeBindThreadId = null,
  running = false,
  hasError = false,
  onPrefetchSession,
  onPrepareSessionSwitch,
  onDeleteSession,
  onLogout,
}: WorkbenchSidebarProps) {
  const storeApi = useWorkbenchStoreApi();
  const params = useParams<{ threadId?: string }>();
  const routeThreadId =
    typeof params?.threadId === "string" && params.threadId
      ? decodeURIComponent(params.threadId)
      : null;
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

  const effectiveActiveThreadId =
    activeBindThreadId ?? routeThreadId ?? activeThreadId;

  const activeSession = useMemo(
    () =>
      sessions.find((item) => item.id === effectiveActiveThreadId) ?? null,
    [effectiveActiveThreadId, sessions]
  );
  const activeSessionStatus = activeSession?.status ?? null;
  const activeTaskPrompt = activeSession?.taskPrompt ?? null;

  // 仅当 running 明确归属于当前绑定的会话时才视为当前会话运行中，避免切换或新建会话过渡帧跨会话串状态
  const activeSessionRunning = Boolean(
    running &&
      effectiveActiveThreadId &&
      activeBindThreadId === effectiveActiveThreadId
  );

  // 当前激活会话与右侧详情页 Header / StatusBar 共享同一份状态推导，保证左右 100% 一致
  const activeStatusMeta = useMemo(
    () =>
      effectiveActiveThreadId
        ? resolveActiveSessionStatusMeta({
            running: activeSessionRunning,
            hasError:
              hasError && activeBindThreadId === effectiveActiveThreadId,
            sessionInitStatus,
            pendingInterrupt,
            activePrState,
            activePrNumber,
            activeSessionStatus,
            activeTaskPrompt,
            hasSandbox,
          })
        : null,
    [
      activeBindThreadId,
      activePrNumber,
      activePrState,
      activeSessionRunning,
      activeSessionStatus,
      activeTaskPrompt,
      effectiveActiveThreadId,
      hasError,
      hasSandbox,
      pendingInterrupt,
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
    onLogout();
  }, [onLogout]);

  const handleToggleSetupGuide = useCallback(() => {
    storeApi.getState().toggleSetupGuide();
  }, [storeApi]);

  const hasUser = Boolean(authState?.user);

  const sidebarContent = (
    <aside className="relative flex h-full w-[296px] shrink-0 flex-col bg-sidebar/80 shadow-2xl dark:bg-sidebar/35 lg:w-[var(--sidebar-width,296px)] lg:shadow-none">
      {/* Starry Banner Backdrop — extends slightly below the header and fades seamlessly into the sidebar background */}
      <div
        aria-hidden="true"
        className="brand-header-starry pointer-events-none absolute inset-x-0 top-0 z-0 h-[88px]"
      >
        {/* Starfield particles & subtle shooting star */}
        <div className="pointer-events-none absolute inset-x-0 top-0 h-16 overflow-hidden">
          {BRAND_STAR_PARTICLES.map((star, idx) => (
            <span
              key={idx}
              className="brand-star-particle"
              style={
                {
                  left: star.left,
                  top: star.top,
                  width: `${star.size}px`,
                  height: `${star.size}px`,
                  backgroundColor: star.color,
                  boxShadow: star.glow,
                  animationDuration: star.duration,
                  animationDelay: star.delay,
                  "--star-dx": star.dx,
                  "--star-dy": star.dy,
                } as React.CSSProperties
              }
            />
          ))}
          <span
            className="brand-shooting-star"
            style={{ top: "24%", right: "14%", width: "42px" }}
          />
          <span
            className="brand-shooting-star"
            style={{
              top: "68%",
              right: "36%",
              width: "30px",
              animationDelay: "3.6s",
              animationDuration: "8.8s",
            }}
          />
        </div>
      </div>

      {/* Brand Header */}
      <div className="relative z-10 flex h-14 shrink-0 items-center justify-between px-4">
        <Link
          href="/"
          onClick={handleCloseSidebar}
          className="relative z-10 flex min-w-0 items-center gap-2.5 focus:outline-none"
        >
          <div className="flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-cyan-300/30 bg-[#090B14] shadow-[0_0_12px_rgba(56,189,248,0.28)]">
            <img
              src="/cloudforge-logo.png"
              alt="CloudForge Logo"
              width={32}
              height={32}
              className="size-full object-cover"
            />
          </div>
          <div className="flex min-w-0 items-baseline gap-1.5">
            <span className="truncate text-[15px] font-semibold tracking-tight text-white drop-shadow-[0_1px_6px_rgba(56,189,248,0.25)]">
              CloudForge
            </span>
            <span className="font-mono text-[11px] tracking-wider text-sky-200/80 uppercase">
              Agent
            </span>
          </div>
        </Link>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={handleCollapseDesktopSidebar}
          title="收起侧边栏"
          aria-label="收起侧边栏"
          className="relative z-10 hidden shrink-0 text-white/80 hover:bg-white/15 hover:text-white lg:inline-flex"
        >
          <PanelLeftClose className="size-4" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={handleCloseSidebar}
          className="relative z-10 shrink-0 text-white/80 hover:bg-white/15 hover:text-white lg:hidden"
          aria-label="收起侧边栏"
        >
          <X className="size-4" />
        </Button>
      </div>

      {/* New Session Action */}
      <div className="relative z-10 px-2 pt-3.5 pb-1">
        <Button
          type="button"
          variant="ghost"
          onClick={handleOpenNewSession}
          className="group h-9 w-full justify-start gap-2.5 rounded-lg px-3 text-sm font-medium text-foreground/85 shadow-none transition-colors hover:bg-secondary/80 hover:text-foreground"
        >
          <SquarePen className="size-4 text-muted-foreground transition-colors group-hover:text-foreground" />
          <span>新建会话</span>
        </Button>
      </div>

      {/* Session List */}
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex items-center justify-between px-4 pt-2.5 pb-2 text-xs font-medium tracking-wide text-muted-foreground">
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
            <div className="mx-1 rounded-lg bg-muted/45 p-3 text-[13px] leading-relaxed text-muted-foreground">
              登录 GitHub 并授权仓库后，即可在此创建独立的 E2B 云端编码会话。
            </div>
          ) : authorizedRepoCount === 0 && sessions.length === 0 ? (
            <div className="mx-1 rounded-lg bg-muted/45 p-3 text-[13px] leading-relaxed text-muted-foreground">
              尚未检测到已授权仓库。请先前往 GitHub 选择允许访问的仓库。
            </div>
          ) : sessions.length === 0 ? (
            <div className="mx-1 rounded-lg bg-muted/45 p-3 text-[13px] leading-relaxed text-muted-foreground">
              暂无会话。点击上方「新建会话」选择仓库并初始化 E2B 沙箱。
            </div>
          ) : (
            sessions.map((session) => {
              const isActive = session.id === effectiveActiveThreadId;
              const isDeleting = Boolean(deletingSessionIds[session.id]);
              const statusMeta =
                isActive && activeThreadId === session.id && activeStatusMeta
                  ? activeStatusMeta
                  : resolveSessionListStatusMeta(session);
              const displayTitle =
                session.taskPrompt && session.taskPrompt !== "新会话"
                  ? session.taskPrompt
                  : `${session.repoFullName} 新会话`;
              const sessionHref = `/conversations/${encodeURIComponent(session.id)}`;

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

                  <Link
                    href={sessionHref}
                    prefetch
                    aria-disabled={isDeleting}
                    aria-current={isActive ? "page" : undefined}
                    onPointerEnter={() => onPrefetchSession(session.id)}
                    onFocus={() => onPrefetchSession(session.id)}
                    onClick={(e) => {
                      if (isDeleting) {
                        e.preventDefault();
                        return;
                      }
                      // 仅在普通左键无修饰键点击时触发瞬时缓存预切换，保留 Cmd/Ctrl 新标签打开能力
                      if (
                        !e.metaKey &&
                        !e.ctrlKey &&
                        !e.shiftKey &&
                        !e.altKey &&
                        e.button === 0
                      ) {
                        onPrepareSessionSwitch(session.id);
                      }
                    }}
                    className={cn(
                      "min-w-0 flex-1 text-left focus:outline-none",
                      isDeleting
                        ? "pointer-events-none cursor-wait"
                        : "cursor-pointer"
                    )}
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
                  </Link>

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
      <div className="p-3">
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
