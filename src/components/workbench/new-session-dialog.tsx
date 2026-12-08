"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ExternalLink,
  FolderGit2,
  GitBranch,
  Globe,
  Loader2,
  Lock,
  RefreshCw,
  Search,
  Settings,
  Terminal,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { GitHubMark } from "@/components/workbench/github-mark";
import type {
  AuthorizedRepository,
  RepositoryBranch,
} from "@/lib/github-app/client";
import { cn } from "@/lib/utils";
import { openGitHubInstallFlow } from "@/lib/workbench/github-popup";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

export interface NewSessionDialogProps {
  onCreateSession: (repo: AuthorizedRepository, baseBranch?: string) => void;
}

export const NewSessionDialog = React.memo(function NewSessionDialog({
  onCreateSession,
}: NewSessionDialogProps) {
  const storeApi = useWorkbenchStoreApi();
  const { open, authState, authorizedRepos, loadingRepos } = useWorkbenchStore(
    useShallow((s) => ({
      open: s.newSessionDialogOpen,
      authState: s.authState,
      authorizedRepos: s.authorizedRepos,
      loadingRepos: s.loadingRepos,
    }))
  );

  const [searchQuery, setSearchQuery] = useState("");
  const [selectedRepoId, setSelectedRepoId] = useState<number | null>(null);
  const [selectedBranch, setSelectedBranch] = useState("");
  const [branches, setBranches] = useState<RepositoryBranch[]>([]);
  const [loadingBranches, setLoadingBranches] = useState(false);
  const [branchError, setBranchError] = useState<string | null>(null);

  const branchCacheRef = useRef<Map<string, RepositoryBranch[]>>(new Map());
  const branchAbortRef = useRef<AbortController | null>(null);

  const filteredRepos = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return authorizedRepos;
    return authorizedRepos.filter((r) => r.fullName.toLowerCase().includes(q));
  }, [authorizedRepos, searchQuery]);

  const selectedRepo = useMemo(
    () => authorizedRepos.find((r) => r.id === selectedRepoId) ?? null,
    [authorizedRepos, selectedRepoId]
  );

  const fetchBranchesForRepo = useCallback(
    async (repo: AuthorizedRepository, forceRefresh = false) => {
      branchAbortRef.current?.abort();

      if (!forceRefresh) {
        const cached = branchCacheRef.current.get(repo.fullName);
        if (cached) {
          setBranches(cached);
          setBranchError(null);
          setLoadingBranches(false);
          return;
        }
      }

      const controller = new AbortController();
      branchAbortRef.current = controller;
      setLoadingBranches(true);
      setBranchError(null);

      try {
        const res = await fetch(
          `/api/github/repos/branches?repo=${encodeURIComponent(repo.fullName)}`,
          { signal: controller.signal }
        );
        const payload = (await res.json()) as {
          branches?: RepositoryBranch[];
          error?: string;
        };
        if (!res.ok) {
          throw new Error(payload.error || `拉取分支失败 (HTTP ${res.status})`);
        }
        const rawList = payload.branches ?? [];
        const sorted = [...rawList].sort((a, b) => {
          if (a.name === repo.defaultBranch) return -1;
          if (b.name === repo.defaultBranch) return 1;
          return a.name.localeCompare(b.name);
        });
        branchCacheRef.current.set(repo.fullName, sorted);
        setBranches(sorted);
        if (sorted.length > 0) {
          const hasDefault = sorted.some((b) => b.name === repo.defaultBranch);
          setSelectedBranch(hasDefault ? repo.defaultBranch : sorted[0].name);
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        setBranchError(
          err instanceof Error ? err.message : "拉取分支列表失败"
        );
        setBranches([
          { name: repo.defaultBranch, protected: false, sha: "" },
        ]);
      } finally {
        if (!controller.signal.aborted) {
          setLoadingBranches(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    return () => {
      branchAbortRef.current?.abort();
    };
  }, []);

  const resetDialogState = useCallback(() => {
    branchAbortRef.current?.abort();
    setSearchQuery("");
    setSelectedRepoId(null);
    setSelectedBranch("");
    setBranches([]);
    setLoadingBranches(false);
    setBranchError(null);
  }, []);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      storeApi.getState().setNewSessionDialogOpen(nextOpen);
      if (!nextOpen) {
        resetDialogState();
      }
    },
    [resetDialogState, storeApi]
  );

  const handleSelectRepo = useCallback(
    (repo: AuthorizedRepository) => {
      setSelectedRepoId(repo.id);
      setSelectedBranch(repo.defaultBranch);
      setBranches([{ name: repo.defaultBranch, protected: false, sha: "" }]);
      void fetchBranchesForRepo(repo);
    },
    [fetchBranchesForRepo]
  );

  const handleRefreshRepos = useCallback(() => {
    branchCacheRef.current.clear();
    void storeApi.getState().loadAuthorizedRepos();
    if (selectedRepo) {
      void fetchBranchesForRepo(selectedRepo, true);
    }
  }, [fetchBranchesForRepo, selectedRepo, storeApi]);

  const handleConfirm = useCallback(() => {
    if (!selectedRepo) return;
    const branch = selectedBranch.trim() || selectedRepo.defaultBranch;
    onCreateSession(selectedRepo, branch);
    resetDialogState();
  }, [onCreateSession, resetDialogState, selectedBranch, selectedRepo]);

  const handleOpenSetup = useCallback(() => {
    const store = storeApi.getState();
    store.setNewSessionDialogOpen(false);
    if (!store.showSetupGuide) {
      store.toggleSetupGuide();
    }
  }, [storeApi]);

  const hasUser = Boolean(authState?.user);
  const isConfigured = Boolean(authState?.configured);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="border-border bg-background text-foreground shadow-xl sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base font-semibold tracking-tight">
            <FolderGit2 className="size-4 text-muted-foreground" />
            新建云端编码会话
          </DialogTitle>
          <DialogDescription className="text-[13px] text-muted-foreground">
            {hasUser && authorizedRepos.length > 0
              ? "选择一个已授权的 GitHub 仓库与基准分支。创建后将立即在 E2B 中初始化隔离沙箱并克隆代码。"
              : "仅支持访问经你通过 GitHub OAuth / GitHub App 明确授权的仓库。"}
          </DialogDescription>
        </DialogHeader>

        {/* Case 1: Not Configured */}
        {!isConfigured ? (
          <div className="flex flex-col items-center gap-3 rounded-lg border border-border bg-secondary/40 p-6 text-center">
            <Settings className="size-6 text-muted-foreground" />
            <div className="text-sm font-medium text-foreground">
              尚未完成 GitHub App / Neon 数据库配置
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              缺少环境变量：
              {authState?.missingVars.join("、") || "请查看配置指引"}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleOpenSetup}
              className="mt-1 text-xs shadow-none"
            >
              查看配置指引
            </Button>
          </div>
        ) : !hasUser ? (
          /* Case 2: Not Logged In */
          <div className="flex flex-col items-center gap-3.5 rounded-lg border border-border bg-secondary/30 p-6 text-center">
            <div className="flex size-11 items-center justify-center rounded-full border border-border bg-background">
              <GitHubMark className="size-5 text-foreground" />
            </div>
            <div className="space-y-1">
              <div className="text-sm font-medium text-foreground">
                请先登录 GitHub 并选择授权仓库
              </div>
              <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
                完成 GitHub 登录后，若尚未选择仓库，系统将自动跳转到 GitHub
                仓库授权页，授权后即可直接创建云端沙箱会话。
              </p>
            </div>
            <Button
              asChild
              size="sm"
              className="mt-1 h-9 gap-2 px-4 text-xs font-medium shadow-none"
            >
              <a href="/api/auth/github/login">
                <GitHubMark className="size-3.5" />
                使用 GitHub 登录并授权仓库
              </a>
            </Button>
          </div>
        ) : authorizedRepos.length === 0 ? (
          /* Case 3: Logged In, 0 Authorized Repos */
          <div className="flex flex-col items-center gap-3.5 rounded-lg border border-border bg-secondary/30 p-6 text-center">
            <div className="flex size-11 items-center justify-center rounded-full border border-border bg-background">
              <FolderGit2 className="size-5 text-muted-foreground" />
            </div>
            <div className="space-y-1">
              <div className="text-sm font-medium text-foreground">
                尚未授权任何 GitHub 仓库
              </div>
              <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
                当前已登录{" "}
                <span className="font-mono text-foreground">
                  @{authState?.user?.login}
                </span>
                ，请前往 GitHub 选择允许 CloudForge 访问的仓库。
              </p>
            </div>
            <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
              {authState?.installUrl ? (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => openGitHubInstallFlow(authState.installUrl!)}
                  className="h-9 gap-1.5 px-4 text-xs font-medium shadow-none"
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
                onClick={handleRefreshRepos}
                className="h-9 gap-1.5 text-xs shadow-none"
              >
                <RefreshCw
                  className={cn("size-3.5", loadingRepos && "animate-spin")}
                />
                刷新仓库列表
              </Button>
            </div>
          </div>
        ) : (
          /* Case 4: Logged In & Authorized Repos Available */
          <div className="flex flex-col gap-3">
            {/* Search & Refresh Bar */}
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={`搜索已授权仓库（共 ${authorizedRepos.length} 个）...`}
                  className="h-9 bg-background pl-8 text-sm shadow-none"
                />
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={loadingRepos}
                onClick={handleRefreshRepos}
                className="h-9 gap-1.5 border-border bg-transparent text-[13px] text-muted-foreground shadow-none hover:bg-accent hover:text-foreground"
              >
                <RefreshCw
                  className={cn("size-3.5", loadingRepos && "animate-spin")}
                />
                刷新
              </Button>
            </div>

            {/* Repo List */}
            <div className="max-h-60 space-y-1 overflow-y-auto rounded-lg border border-border bg-secondary/20 p-1.5">
              {loadingRepos && authorizedRepos.length === 0 ? (
                <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" />
                  正在同步授权仓库...
                </div>
              ) : filteredRepos.length === 0 ? (
                <div className="py-8 text-center text-xs text-muted-foreground">
                  未找到匹配「{searchQuery}」的仓库
                </div>
              ) : (
                filteredRepos.map((repo) => {
                  const isSelected = repo.id === selectedRepoId;
                  return (
                    <button
                      key={repo.id}
                      type="button"
                      onClick={() => handleSelectRepo(repo)}
                      className={cn(
                        "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md border px-3 py-2 text-left transition-colors",
                        isSelected
                          ? "border-foreground/40 bg-secondary text-foreground"
                          : "border-transparent bg-transparent text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
                      )}
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        {repo.private ? (
                          <Lock className="size-3.5 shrink-0 text-muted-foreground" />
                        ) : (
                          <Globe className="size-3.5 shrink-0 text-muted-foreground" />
                        )}
                        <div className="min-w-0">
                          <div className="truncate font-mono text-[13px] font-medium text-foreground">
                            {repo.fullName}
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                            <GitBranch className="size-3.5" />
                            <span>{repo.defaultBranch}</span>
                          </div>
                        </div>
                      </div>
                      {isSelected ? (
                        <Check className="size-4 shrink-0 text-foreground" />
                      ) : null}
                    </button>
                  );
                })
              )}
            </div>

            {/* Selected Repo Branch Selector & Manage Link */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              {selectedRepo ? (
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <label
                    htmlFor="new-session-branch"
                    className="shrink-0 text-[13px] text-muted-foreground"
                  >
                    基准分支
                  </label>
                  <Select
                    disabled={loadingBranches}
                    value={selectedBranch || selectedRepo.defaultBranch}
                    onValueChange={setSelectedBranch}
                  >
                    <SelectTrigger
                      id="new-session-branch"
                      className="h-9 w-[220px] bg-background font-mono text-[13px] shadow-none"
                    >
                      <div className="flex min-w-0 items-center gap-1.5 truncate">
                        {loadingBranches ? (
                          <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" />
                        ) : (
                          <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
                        )}
                        <SelectValue placeholder="选择分支" />
                      </div>
                    </SelectTrigger>
                    <SelectContent className="max-h-60 border-border bg-popover text-popover-foreground">
                      {branches.map((branch) => (
                        <SelectItem
                          key={branch.name}
                          value={branch.name}
                          className="font-mono text-[13px]"
                        >
                          <span className="inline-flex items-center gap-1.5">
                            <span>{branch.name}</span>
                            {branch.name === selectedRepo.defaultBranch ? (
                              <span className="text-xs text-muted-foreground">
                                (默认)
                              </span>
                            ) : null}
                            {branch.protected ? (
                              <Lock className="size-3 text-muted-foreground" />
                            ) : null}
                          </span>
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ) : (
                <div className="text-[13px] text-muted-foreground">
                  请选择一个目标仓库
                </div>
              )}

              {authState?.installUrl ? (
                <button
                  type="button"
                  onClick={() => openGitHubInstallFlow(authState.installUrl!)}
                  className="inline-flex cursor-pointer items-center gap-1 text-[13px] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                >
                  管理授权仓库
                  <ExternalLink className="size-3.5" />
                </button>
              ) : null}
            </div>

            {branchError ? (
              <div className="text-xs text-muted-foreground">
                获取全部分支失败（{branchError}），当前已回退到默认分支。
              </div>
            ) : null}

            <div className="flex items-center gap-2 rounded-md border border-border bg-secondary/30 px-3 py-2 text-xs text-muted-foreground">
              <Terminal className="size-4 shrink-0 text-foreground" />
              <span>
                创建会话后将立即在 E2B Firecracker
                沙箱中克隆该仓库并建立特性分支，删除会话时同步销毁沙箱。
              </span>
            </div>
          </div>
        )}

        <DialogFooter className="gap-2 sm:justify-end">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => handleOpenChange(false)}
            className="h-9 text-[13px] shadow-none"
          >
            取消
          </Button>
          {hasUser && authorizedRepos.length > 0 ? (
            <Button
              type="button"
              size="sm"
              disabled={!selectedRepo || loadingBranches}
              onClick={handleConfirm}
              className="h-9 gap-1.5 text-[13px] font-medium shadow-none"
            >
              创建会话并初始化沙箱
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
});
