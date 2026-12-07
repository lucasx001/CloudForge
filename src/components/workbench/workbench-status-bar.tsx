"use client";

import React from "react";
import { Square } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { Button } from "@/components/ui/button";
import {
  StatusBanner,
  type StatusBannerBadge,
} from "@/components/workbench/status-banner";
import { useWorkbenchStore } from "@/stores/workbench-store-provider";

export interface WorkbenchStatusBarProps {
  running: boolean;
  onStop: () => void;
}

export const WorkbenchStatusBar = React.memo(function WorkbenchStatusBar({
  running,
  onStop,
}: WorkbenchStatusBarProps) {
  const { threadId, phaseBanner, authMode } = useWorkbenchStore(
    useShallow((s) => ({
      threadId: s.threadId,
      phaseBanner: s.phaseBanner,
      authMode: s.authMode,
    }))
  );

  if (!threadId) return null;

  const badge: StatusBannerBadge | null =
    authMode === "github_app" ? { label: "GitHub App 授权" } : null;

  const stopAction = running ? (
    <Button
      type="button"
      variant="outline"
      size="xs"
      onClick={onStop}
      className="h-6 border-border bg-background px-2 text-[11px] font-medium text-foreground shadow-none hover:bg-accent"
    >
      <Square className="size-2.5 fill-current" />
      停止
    </Button>
  ) : null;

  return (
    <StatusBanner message={phaseBanner} badge={badge} action={stopAction} />
  );
});
