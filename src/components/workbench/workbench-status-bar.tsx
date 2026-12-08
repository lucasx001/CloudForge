"use client";

import React, { useCallback, useMemo } from "react";
import { FileDiff, Lock, RotateCcw, Square } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { Button } from "@/components/ui/button";
import { SessionStatusIcon } from "@/components/workbench/session-status-badge";
import {
  StatusBanner,
  type StatusBannerBadge,
} from "@/components/workbench/status-banner";
import { resolveActiveSessionStatusMeta } from "@/lib/workbench/session-status";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

export interface WorkbenchStatusBarProps {
  running: boolean;
  hasError?: boolean;
  onStop: () => void;
}

export const WorkbenchStatusBar = React.memo(function WorkbenchStatusBar({
  running,
  hasError,
  onStop,
}: WorkbenchStatusBarProps) {
  const storeApi = useWorkbenchStoreApi();
  const {
    threadId,
    phaseBanner,
    authMode,
    sessionInitStatus,
    pendingInterrupt,
    activePrState,
    activePrNumber,
    hasSandbox,
    diffPanelOpen,
    activeSessionStatus,
  } = useWorkbenchStore(
    useShallow((s) => ({
      threadId: s.threadId,
      phaseBanner: s.phaseBanner,
      authMode: s.authMode,
      sessionInitStatus: s.sessionInitStatus,
      pendingInterrupt: s.pendingInterrupt,
      activePrState: s.activePrState,
      activePrNumber: s.activePrNumber,
      hasSandbox: Boolean(s.sandboxMeta),
      diffPanelOpen: s.diffPanelOpen,
      activeSessionStatus:
        s.sessions.find((item) => item.id === s.threadId)?.status ?? null,
    }))
  );

  const handleOpenDiffPanel = useCallback(() => {
    storeApi.getState().setDiffPanelOpen(true);
  }, [storeApi]);

  const handleOpenReopenDialog = useCallback(() => {
    storeApi.getState().setClosedPrDialogOpen(true);
  }, [storeApi]);

  const statusMeta = useMemo(
    () =>
      resolveActiveSessionStatusMeta({
        running,
        hasError,
        sessionInitStatus,
        pendingInterrupt,
        activePrState,
        activePrNumber,
        activeSessionStatus,
        hasSandbox,
      }),
    [
      activePrNumber,
      activePrState,
      activeSessionStatus,
      hasError,
      hasSandbox,
      pendingInterrupt,
      running,
      sessionInitStatus,
    ]
  );

  if (!threadId) return null;

  const badge: StatusBannerBadge | null = statusMeta.isLocked
    ? { label: "只读锁定" }
    : authMode === "github_app"
      ? { label: "GitHub App 授权" }
      : null;

  const leadingIcon = (
    <span className="inline-flex shrink-0 items-center gap-1">
      <SessionStatusIcon
        icon={statusMeta.icon}
        spin={statusMeta.spinIcon}
        className={statusMeta.iconClassName}
      />
      {statusMeta.isLocked ? (
        <Lock className="size-3 text-purple-600 dark:text-purple-400" />
      ) : null}
    </span>
  );

  let action: React.ReactNode = null;
  if (running) {
    action = (
      <Button
        type="button"
        variant="outline"
        size="xs"
        onClick={onStop}
        className="h-7 gap-1.5 border-border bg-background/90 px-2.5 text-xs font-medium text-foreground shadow-none hover:bg-accent"
      >
        <Square className="size-2.5 fill-current" />
        停止
      </Button>
    );
  } else if (statusMeta.key === "awaiting_approval" && !diffPanelOpen) {
    action = (
      <Button
        type="button"
        variant="outline"
        size="xs"
        onClick={handleOpenDiffPanel}
        className="h-7 gap-1.5 border-amber-500/40 bg-background/90 px-2.5 text-xs font-medium text-amber-800 shadow-none hover:bg-amber-500/10 dark:text-amber-300"
      >
        <FileDiff className="size-3.5" />
        打开 Diff 审阅
      </Button>
    );
  } else if (statusMeta.key === "pr_closed") {
    action = (
      <Button
        type="button"
        variant="outline"
        size="xs"
        onClick={handleOpenReopenDialog}
        className="h-7 gap-1.5 border-rose-500/35 bg-background/90 px-2.5 text-xs font-medium text-rose-700 shadow-none hover:bg-rose-500/10 dark:text-rose-300"
      >
        <RotateCcw className="size-3.5" />
        Reopen PR
      </Button>
    );
  }

  return (
    <StatusBanner
      message={phaseBanner}
      leadingIcon={leadingIcon}
      badge={badge}
      action={action}
      className={statusMeta.bannerClassName}
    />
  );
});
