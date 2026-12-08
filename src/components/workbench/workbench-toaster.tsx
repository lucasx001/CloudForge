"use client";

import React, { useCallback } from "react";
import { AlertCircle, Check, Info, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { ToastItem } from "@/stores/types";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

function ToastCard({
  toast,
  onDismiss,
  slideClassName,
}: {
  toast: ToastItem;
  onDismiss: (id: string) => void;
  slideClassName: string;
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        "pointer-events-auto flex items-start justify-between gap-2.5 rounded-lg border bg-popover px-3.5 py-2.5 text-xs text-popover-foreground shadow-lg animate-in fade-in-0 duration-200",
        slideClassName,
        toast.kind === "error"
          ? "border-destructive/60"
          : toast.position === "top-center"
            ? "border-foreground/30"
            : "border-border"
      )}
    >
      <span className="flex items-start gap-2 pt-0.5">
        {toast.kind === "error" ? (
          <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-destructive" />
        ) : toast.kind === "info" ? (
          <Info className="mt-0.5 size-3.5 shrink-0 text-foreground" />
        ) : (
          <Check className="mt-0.5 size-3.5 shrink-0 text-foreground" />
        )}
        <span className="leading-relaxed">{toast.text}</span>
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        onClick={() => onDismiss(toast.id)}
        aria-label="关闭提示"
        className="size-5 shrink-0 text-muted-foreground hover:bg-transparent hover:text-foreground"
      >
        <X className="size-3.5" />
      </Button>
    </div>
  );
}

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

  const topCenterToasts = toasts.filter((t) => t.position === "top-center");
  const bottomRightToasts = toasts.filter((t) => t.position !== "top-center");

  return (
    <>
      {topCenterToasts.length > 0 ? (
        <div
          role="region"
          aria-label="顶部状态提示"
          className="pointer-events-none fixed top-4 left-1/2 z-50 flex w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 flex-col gap-2"
        >
          {topCenterToasts.map((toast) => (
            <ToastCard
              key={toast.id}
              toast={toast}
              onDismiss={handleDismiss}
              slideClassName="slide-in-from-top-2"
            />
          ))}
        </div>
      ) : null}

      {bottomRightToasts.length > 0 ? (
        <div
          role="region"
          aria-label="操作提示"
          className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-[calc(100vw-2rem)] max-w-sm flex-col gap-2"
        >
          {bottomRightToasts.map((toast) => (
            <ToastCard
              key={toast.id}
              toast={toast}
              onDismiss={handleDismiss}
              slideClassName="slide-in-from-bottom-2"
            />
          ))}
        </div>
      ) : null}
    </>
  );
});
