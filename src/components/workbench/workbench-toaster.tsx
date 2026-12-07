"use client";

import React, { useCallback } from "react";
import { AlertCircle, Check, Info, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

export const WorkbenchToaster = React.memo(function WorkbenchToaster() {
  const storeApi = useWorkbenchStoreApi();
  const toasts = useWorkbenchStore((s) => s.toasts);

  const handleDismiss = useCallback(
    (id: string) => {
      storeApi.getState().dismissToast(id);
    },
    [storeApi]
  );

  if (toasts.length === 0) return null;

  return (
    <div
      role="region"
      aria-label="操作提示"
      className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-[calc(100vw-2rem)] max-w-sm flex-col gap-2"
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          role="status"
          aria-live="polite"
          className={cn(
            "pointer-events-auto flex items-start justify-between gap-2.5 rounded-lg border bg-popover px-3.5 py-2.5 text-xs text-popover-foreground shadow-lg animate-in fade-in-0 slide-in-from-bottom-2 duration-200",
            toast.kind === "error"
              ? "border-destructive/60"
              : "border-border"
          )}
        >
          <span className="flex items-start gap-2 pt-0.5">
            {toast.kind === "error" ? (
              <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-destructive" />
            ) : toast.kind === "info" ? (
              <Info className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <Check className="mt-0.5 size-3.5 shrink-0 text-foreground" />
            )}
            <span className="leading-relaxed">{toast.text}</span>
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={() => handleDismiss(toast.id)}
            aria-label="关闭提示"
            className="size-5 shrink-0 text-muted-foreground hover:bg-transparent hover:text-foreground"
          >
            <X className="size-3.5" />
          </Button>
        </div>
      ))}
    </div>
  );
});
