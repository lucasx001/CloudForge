"use client";

import React, { useCallback, useRef, useState } from "react";
import { cn } from "@/lib/utils";

export interface ResizeHandleProps {
  /**
   * "right": 拖拽手柄位于面板右侧（向右拖增宽，如左侧 Sidebar）
   * "left":  拖拽手柄位于面板左侧（向左拖增宽，如右侧 Diff 面板）
   */
  direction: "left" | "right";
  label: string;
  getCurrentWidth: () => number;
  onResize: (nextWidth: number) => void;
  onResizeEnd?: (finalWidth: number) => void;
  onReset?: () => void;
  className?: string;
}

export const ResizeHandle = React.memo(function ResizeHandle({
  direction,
  label,
  getCurrentWidth,
  onResize,
  onResizeEnd,
  onReset,
  className,
}: ResizeHandleProps) {
  const [dragging, setDragging] = useState(false);
  const dragStateRef = useRef<{
    startX: number;
    startWidth: number;
    lastWidth: number;
  } | null>(null);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const target = e.currentTarget;
      target.setPointerCapture(e.pointerId);

      const startWidth = getCurrentWidth();
      dragStateRef.current = {
        startX: e.clientX,
        startWidth,
        lastWidth: startWidth,
      };
      setDragging(true);
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
    },
    [getCurrentWidth]
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const state = dragStateRef.current;
      if (!state) return;
      const deltaX = e.clientX - state.startX;
      const nextWidth =
        direction === "right"
          ? state.startWidth + deltaX
          : state.startWidth - deltaX;
      state.lastWidth = nextWidth;
      onResize(nextWidth);
    },
    [direction, onResize]
  );

  const finishDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const state = dragStateRef.current;
      if (!state) return;
      dragStateRef.current = null;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      setDragging(false);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      onResizeEnd?.(state.lastWidth);
    },
    [onResizeEnd]
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      const step = e.shiftKey ? 40 : 16;
      const sign =
        (e.key === "ArrowRight" ? 1 : -1) * (direction === "right" ? 1 : -1);
      const nextWidth = getCurrentWidth() + sign * step;
      onResize(nextWidth);
      onResizeEnd?.(nextWidth);
    },
    [direction, getCurrentWidth, onResize, onResizeEnd]
  );

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={label}
      title={`${label}（双击恢复默认宽度）`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishDrag}
      onPointerCancel={finishDrag}
      onDoubleClick={onReset}
      onKeyDown={handleKeyDown}
      className={cn(
        "group relative z-20 hidden w-1.5 shrink-0 cursor-col-resize touch-none select-none items-center justify-center focus:outline-none lg:flex",
        className
      )}
    >
      <div
        className={cn(
          "h-full w-px transition-all duration-150",
          dragging
            ? "w-0.5 bg-foreground/55"
            : "bg-transparent group-hover:w-0.5 group-hover:bg-foreground/25 group-focus-visible:w-0.5 group-focus-visible:bg-foreground/40"
        )}
      />
    </div>
  );
});
