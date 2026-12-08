"use client";

import React from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export interface StatusBannerBadge {
  label: string;
}

export interface StatusBannerProps {
  message: string;
  leadingIcon?: React.ReactNode;
  badge?: StatusBannerBadge | null;
  action?: React.ReactNode;
  className?: string;
}

export const StatusBanner = React.memo(function StatusBanner({
  message,
  leadingIcon,
  badge,
  action,
  className,
}: StatusBannerProps) {
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-3 border-b border-border bg-secondary/25 px-4 py-2 text-[13px] text-muted-foreground transition-colors",
        className
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {leadingIcon}
        <span className="truncate font-medium">{message}</span>
        {badge ? (
          <Badge
            variant="outline"
            className="rounded-md border-border/80 bg-background/80 px-2 py-0 text-xs font-normal text-muted-foreground"
          >
            {badge.label}
          </Badge>
        ) : null}
      </div>
      {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
    </div>
  );
});
