"use client";

import React from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

export interface StatusBannerBadge {
  label: string;
}

export interface StatusBannerProps {
  message: string;
  badge?: StatusBannerBadge | null;
  action?: React.ReactNode;
  className?: string;
}

export const StatusBanner = React.memo(function StatusBanner({
  message,
  badge,
  action,
  className,
}: StatusBannerProps) {
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-2.5 border-b border-border bg-secondary/25 px-4 py-1.5 text-xs text-muted-foreground",
        className
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="truncate">{message}</span>
        {badge ? (
          <Badge
            variant="outline"
            className="rounded-md border-border bg-background px-2 py-0 text-[10px] font-normal text-muted-foreground"
          >
            {badge.label}
          </Badge>
        ) : null}
      </div>
      {action ?? null}
    </div>
  );
});
