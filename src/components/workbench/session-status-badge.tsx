"use client";

import React from "react";
import {
  AlertCircle,
  CheckCircle2,
  CirclePause,
  FileCheck2,
  FileDiff,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  Loader2,
  Lock,
  MessageCircleQuestion,
} from "lucide-react";
import { cn } from "@/lib/utils";
import type {
  SessionStatusIconName,
  SessionStatusVisualMeta,
} from "@/lib/workbench/session-status";

function SessionStatusIcon({
  icon,
  spin,
  className,
}: {
  icon: SessionStatusIconName;
  spin?: boolean;
  className?: string;
}) {
  switch (icon) {
    case "loader":
      return (
        <Loader2
          className={cn("size-3.5 shrink-0", spin && "animate-spin", className)}
        />
      );
    case "file-diff":
      return <FileDiff className={cn("size-3.5 shrink-0", className)} />;
    case "message-question":
      return (
        <MessageCircleQuestion className={cn("size-3.5 shrink-0", className)} />
      );
    case "file-check":
      return <FileCheck2 className={cn("size-3.5 shrink-0", className)} />;
    case "git-merge":
      return <GitMerge className={cn("size-3.5 shrink-0", className)} />;
    case "git-pr-closed":
      return (
        <GitPullRequestClosed className={cn("size-3.5 shrink-0", className)} />
      );
    case "git-pr":
      return <GitPullRequest className={cn("size-3.5 shrink-0", className)} />;
    case "alert-circle":
      return <AlertCircle className={cn("size-3.5 shrink-0", className)} />;
    case "check-circle":
      return <CheckCircle2 className={cn("size-3.5 shrink-0", className)} />;
    case "check-dot":
      return (
        <span
          className={cn(
            "inline-block size-2 shrink-0 rounded-full bg-current",
            className
          )}
        />
      );
    case "pause-circle":
    default:
      return <CirclePause className={cn("size-3.5 shrink-0", className)} />;
  }
}

export interface SessionStatusPillProps {
  meta: SessionStatusVisualMeta;
  compact?: boolean;
  showLock?: boolean;
  className?: string;
}

export const SessionStatusPill = React.memo(function SessionStatusPill({
  meta,
  compact = false,
  showLock = false,
  className,
}: SessionStatusPillProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-full border font-medium whitespace-nowrap",
        compact ? "px-2 py-0.5 text-xs" : "px-2.5 py-0.5 text-xs",
        meta.pillClassName,
        className
      )}
    >
      <SessionStatusIcon
        icon={meta.icon}
        spin={meta.spinIcon}
        className={cn(compact ? "size-3" : "size-3.5", meta.iconClassName)}
      />
      <span>{compact ? meta.shortLabel : meta.label}</span>
      {showLock && meta.isLocked ? (
        <Lock className="size-3 shrink-0 opacity-80" />
      ) : null}
    </span>
  );
});
