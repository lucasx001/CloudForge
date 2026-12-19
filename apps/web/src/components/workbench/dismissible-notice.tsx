"use client";

import React from "react";
import { AlertCircle, Check, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface DismissibleNoticeProps {
  kind: "error" | "success";
  text: string;
  onDismiss: () => void;
  className?: string;
}

export const DismissibleNotice = React.memo(function DismissibleNotice({
  kind,
  text,
  onDismiss,
  className,
}: DismissibleNoticeProps) {
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-2 border-b border-border bg-secondary/50 px-4 py-2 text-xs text-foreground",
        className
      )}
    >
      <span className="flex items-center gap-2">
        {kind === "error" ? (
          <AlertCircle className="size-3.5 shrink-0 text-destructive" />
        ) : (
          <Check className="size-3.5 shrink-0 text-foreground" />
        )}
        <span>{text}</span>
      </span>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        onClick={onDismiss}
        className="h-auto p-0.5 text-muted-foreground hover:bg-transparent hover:text-foreground"
      >
        <X className="size-3.5" />
        关闭
      </Button>
    </div>
  );
});
