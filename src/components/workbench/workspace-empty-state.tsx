"use client";

import React from "react";
import {
  AlertCircle,
  Check,
  ExternalLink,
  FolderGit2,
  Loader2,
  Plus,
  RefreshCw,
  Server,
  Settings,
  Terminal,
  Trash2,
} from "lucide-react";
import { ConversationEmptyState } from "@/components/ai-elements/conversation";
import { Suggestion, Suggestions } from "@/components/ai-elements/suggestion";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { GitHubMark } from "@/components/workbench/github-mark";
import { cn } from "@/lib/utils";
import type { QuickExample } from "@/lib/workbench/commands";
import { openGitHubInstallFlow } from "@/lib/workbench/github-popup";
import type { SandboxMeta, SessionInitStatus } from "@/stores/types";

export interface WorkspaceEmptyStateProps {
  authLoaded: boolean;
  isConfigured: boolean;
  userLogin: string | null;
  installUrl: string | null;
  authorizedRepoCount: number;
  loadingRepos: boolean;
  activeThreadId: string | null;
  activeRepoFullName: string | null;
  sandboxMeta: SandboxMeta | null;
  sessionInitStatus: SessionInitStatus;
  sessionInitMessage: string;
  loadingSessionDetail: boolean;
  examples: readonly QuickExample[];
  disabled?: boolean;
  onOpenNewSession: () => void;
  onRefreshRepos: () => void;
  onToggleSetupGuide: () => void;
  onDeleteActiveSession: () => void;
  onSelectExample: (prompt: string) => void;
}

export const WorkspaceEmptyState = React.memo(function WorkspaceEmptyState({
  authLoaded,
  isConfigured,
  userLogin,
  installUrl,
  authorizedRepoCount,
  loadingRepos,
  activeThreadId,
  activeRepoFullName,
  sandboxMeta,
  sessionInitStatus,
  sessionInitMessage,
  loadingSessionDetail,
  examples,
  disabled = false,
  onOpenNewSession,
  onRefreshRepos,
  onToggleSetupGuide,
  onDeleteActiveSession,
  onSelectExample,
}: WorkspaceEmptyStateProps) {
  if (!authLoaded || loadingSessionDetail) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 py-20 text-center">
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
        <p className="text-sm text-muted-foreground">
          {loadingSessionDetail
            ? "正在恢复会话上下文与沙箱状态..."
            : "正在加载工作台..."}
        </p>
      </div>
    );
  }

  // 1. No active session selected
  if (!activeThreadId) {
    if (!isConfigured) {
      return (
        <div className="mx-auto flex w-full max-w-md flex-1 flex-col items-center justify-center gap-4 py-16 text-center">
          <div className="flex size-11 items-center justify-center rounded-lg border border-border bg-secondary">
            <Settings className="size-5 text-foreground" />
          </div>
          <div className="space-y-1.5">
            <h2 className="text-base font-semibold tracking-tight text-foreground">
              请先完成 Neon 与 GitHub App 配置
            </h2>
            <p className="text-sm leading-relaxed text-muted-foreground">
              CloudForge 依赖 GitHub OAuth / GitHub App 授权仓库访问，并需要
              Neon PostgreSQL 持久化会话与检查点。
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onToggleSetupGuide}
            className="gap-1.5 text-[13px] shadow-none"
          >
            <Settings className="size-3.5" />
            查看配置指引
          </Button>
        </div>
      );
    }

    if (!userLogin) {
      return (
        <div className="mx-auto flex w-full max-w-md flex-1 flex-col items-center justify-center gap-5 py-16 text-center">
          <div className="flex size-12 items-center justify-center rounded-lg border border-border bg-secondary">
            <GitHubMark className="size-6 text-foreground" />
          </div>
          <div className="space-y-2">
            <h2 className="text-lg font-semibold tracking-tight text-foreground">
              连接 GitHub 并授权你的代码仓库
            </h2>
            <p className="text-sm leading-relaxed text-muted-foreground">
              CloudForge 仅操作经你通过 GitHub OAuth
              明确授权的仓库。登录后若尚未授权仓库，将自动引导你前往 GitHub
              选择仓库。
            </p>
          </div>
          <Button
            asChild
            size="default"
            className="h-10 gap-2 px-5 text-sm font-medium shadow-none"
          >
            <a href="/api/auth/github/login">
              <GitHubMark className="size-3.5" />
              使用 GitHub 登录并选择授权仓库
            </a>
          </Button>
        </div>
      );
    }

    if (authorizedRepoCount === 0) {
      return (
        <div className="mx-auto flex w-full max-w-md flex-1 flex-col items-center justify-center gap-5 py-16 text-center">
          <div className="flex size-12 items-center justify-center rounded-lg border border-border bg-secondary">
            <FolderGit2 className="size-5 text-foreground" />
          </div>
          <div className="space-y-2">
            <h2 className="text-lg font-semibold tracking-tight text-foreground">
              请选择允许授权给 CloudForge 的仓库
            </h2>
            <p className="text-sm leading-relaxed text-muted-foreground">
              已登录{" "}
              <span className="font-mono text-foreground">@{userLogin}</span>
              ，但尚未授权任何仓库。前往 GitHub
              选择仓库后，即可为其创建独立的 E2B 云端沙箱会话。
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {installUrl ? (
              <Button
                type="button"
                size="sm"
                onClick={() => openGitHubInstallFlow(installUrl)}
                className="h-9 gap-1.5 px-4 text-[13px] font-medium shadow-none"
              >
                前往 GitHub 选择授权仓库
                <ExternalLink className="size-3.5" />
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loadingRepos}
              onClick={onRefreshRepos}
              className="h-9 gap-1.5 text-[13px] shadow-none"
            >
              <RefreshCw
                className={cn("size-3.5", loadingRepos && "animate-spin")}
              />
              刷新仓库列表
            </Button>
          </div>
        </div>
      );
    }

    return (
      <div className="mx-auto flex w-full max-w-md flex-1 flex-col items-center justify-center gap-5 py-16 text-center">
        <div className="flex size-12 items-center justify-center overflow-hidden rounded-xl border border-indigo-400/25 bg-[#090B14] shadow-[0_4px_18px_-4px_rgba(79,70,229,0.4)]">
          <img
            src="/cloudforge-logo.png"
            alt="CloudForge Logo"
            width={48}
            height={48}
            className="size-full object-cover"
          />
        </div>
        <div className="space-y-2">
          <h2 className="text-lg font-semibold tracking-tight text-foreground">
            @{userLogin} · 云端编程工作区
          </h2>
          <p className="text-sm leading-relaxed text-muted-foreground">
            已授权{" "}
            <strong className="font-medium text-foreground">
              {authorizedRepoCount}
            </strong>{" "}
            个 GitHub
            仓库。选择一个仓库新建会话，系统将立即初始化专属 E2B 云端沙箱。
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button
            type="button"
            size="sm"
            onClick={onOpenNewSession}
            className="h-9 gap-1.5 px-4 text-[13px] font-medium shadow-none"
          >
            <Plus className="size-4" />
            选择仓库并新建会话
          </Button>
          {installUrl ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => openGitHubInstallFlow(installUrl)}
              className="h-9 gap-1.5 text-[13px] shadow-none"
            >
              管理授权仓库
              <ExternalLink className="size-3.5" />
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  // 2. Active session is initializing E2B sandbox
  if (sessionInitStatus === "initializing" || sessionInitStatus === "cloning") {
    return (
      <div className="mx-auto flex w-full max-w-md flex-1 flex-col items-center justify-center gap-4 py-16 text-center">
        <div className="flex size-11 items-center justify-center rounded-lg border border-border bg-secondary">
          <Loader2 className="size-5 animate-spin text-foreground" />
        </div>
        <div className="space-y-2">
          <h2 className="text-base font-semibold tracking-tight text-foreground">
            正在初始化 E2B 云端沙箱
          </h2>
          {activeRepoFullName ? (
            <div className="inline-flex items-center gap-1.5 rounded-md border border-border bg-secondary/50 px-2.5 py-1 font-mono text-[13px] text-foreground">
              <FolderGit2 className="size-4 text-muted-foreground" />
              {activeRepoFullName}
            </div>
          ) : null}
          <p className="pt-0.5 text-sm leading-relaxed text-muted-foreground">
            {sessionInitMessage ||
              "正在分配 Firecracker 微虚拟机并克隆代码仓库..."}
          </p>
        </div>
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          <span
            className={cn(
              "inline-flex items-center gap-1",
              sessionInitStatus === "initializing"
                ? "text-foreground"
                : "text-muted-foreground"
            )}
          >
            {sessionInitStatus === "initializing" ? (
              <Loader2 className="size-3 animate-spin" />
            ) : (
              <Check className="size-3 text-foreground" />
            )}
            分配 E2B 沙箱
          </span>
          <span className="text-border">/</span>
          <span
            className={cn(
              "inline-flex items-center gap-1",
              sessionInitStatus === "cloning"
                ? "text-foreground"
                : "text-muted-foreground/60"
            )}
          >
            {sessionInitStatus === "cloning" ? (
              <Loader2 className="size-3 animate-spin" />
            ) : (
              <Server className="size-3" />
            )}
            克隆仓库并创建分支
          </span>
        </div>
      </div>
    );
  }

  // 3. Active session failed to initialize sandbox
  if (sessionInitStatus === "error") {
    return (
      <div className="mx-auto flex w-full max-w-md flex-1 flex-col items-center justify-center gap-4 py-16 text-center">
        <div className="flex size-11 items-center justify-center rounded-lg border border-border bg-secondary">
          <AlertCircle className="size-5 text-destructive" />
        </div>
        <div className="space-y-1.5">
          <h2 className="text-base font-semibold text-foreground">
            E2B 沙箱初始化失败
          </h2>
          <p className="text-sm leading-relaxed text-muted-foreground">
            {sessionInitMessage}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onDeleteActiveSession}
            className="gap-1.5 text-[13px] shadow-none"
          >
            <Trash2 className="size-3.5" />
            删除此会话
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={onOpenNewSession}
            className="gap-1.5 text-[13px] shadow-none"
          >
            <Plus className="size-3.5" />
            重新新建会话
          </Button>
        </div>
      </div>
    );
  }

  // 4. Active session is ready and has no messages yet
  return (
    <ConversationEmptyState
      className="mx-auto w-full max-w-2xl items-start justify-start p-2 text-left"
      icon={
        <div className="flex size-10 items-center justify-center rounded-lg border border-border bg-secondary">
          <Terminal className="size-4 text-foreground" />
        </div>
      }
      title={activeRepoFullName ?? "云端工作区已就绪"}
      description="当前会话已绑定专属 E2B Firecracker 沙箱，Agent 会根据你的输入自主决定直接解答、探索仓库、先规划再修改或直接改代码；输入 /plan 可先输出 implement.md 供审阅。"
    >
      <div className="flex w-full flex-col gap-4">
        {sandboxMeta ? (
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant="outline"
              className="gap-1.5 rounded-md border-border bg-secondary/50 px-2.5 py-1 font-mono text-xs font-normal text-foreground"
            >
              <span className="size-2 rounded-full bg-emerald-500" />
              E2B {sandboxMeta.sandboxId}
            </Badge>
            <Badge
              variant="outline"
              className="rounded-md border-border bg-transparent px-2.5 py-1 font-mono text-xs font-normal text-muted-foreground"
            >
              {sandboxMeta.baseBranch} → {sandboxMeta.workBranch}
            </Badge>
          </div>
        ) : null}

        <div className="flex flex-col gap-2.5">
          <div className="text-xs font-medium tracking-wide text-muted-foreground">
            快速开始
          </div>
          <Suggestions className="w-full flex-col items-stretch gap-2.5">
            {examples.map((ex) => (
              <Suggestion
                key={ex.label}
                suggestion={ex.prompt}
                disabled={disabled}
                onClick={() => onSelectExample(ex.prompt)}
                className="h-auto w-full flex-col items-start gap-1.5 rounded-lg border-border bg-secondary/40 px-4 py-3 text-left text-sm leading-relaxed whitespace-normal text-foreground shadow-none hover:border-foreground/30 hover:bg-secondary"
              >
                <span className="font-mono text-xs font-medium text-muted-foreground">
                  {ex.label}
                </span>
                <span className="font-normal text-foreground">{ex.prompt}</span>
              </Suggestion>
            ))}
          </Suggestions>
        </div>
      </div>
    </ConversationEmptyState>
  );
});
