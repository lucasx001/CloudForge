"use client";

import { getModelContextWindow } from "@cloudforge/llm/catalog";
import { Minimize2 } from "lucide-react";
import React from "react";
import { useShallow } from "zustand/react/shallow";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import {
  formatCompactTokens,
  formatExactTokens,
} from "@/lib/workbench/usage-format";
import { useWorkbenchStore } from "@/stores/workbench-store-provider";

const RING_RADIUS = 6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export interface ContextUsageIndicatorProps {
  threadId: string | null;
  disabled?: boolean;
  onRequestCompact: () => void;
}

export const ContextUsageIndicator = React.memo(function ContextUsageIndicator({
  threadId,
  disabled = false,
  onRequestCompact,
}: ContextUsageIndicatorProps) {
  const { contextStatus, activeModel } = useWorkbenchStore(
    useShallow((s) => ({
      contextStatus: threadId ? (s.contextStatusByThread[threadId] ?? null) : null,
      activeModel: s.activeModel,
    }))
  );

  if (!threadId || !contextStatus || contextStatus.contextTokens <= 0) {
    return null;
  }

  const contextWindow =
    contextStatus.contextWindow > 0
      ? contextStatus.contextWindow
      : getModelContextWindow(activeModel);
  const rawRatio = contextWindow > 0 ? contextStatus.contextTokens / contextWindow : 0;
  const clampedRatio = Math.min(1, Math.max(0, rawRatio));
  const percent = Math.min(100, Math.round(rawRatio * 100));
  const dashOffset =
    Math.round(RING_CIRCUMFERENCE * (1 - clampedRatio) * 100) / 100;

  const isCritical = rawRatio >= 0.8;
  const isHigh = rawRatio >= 0.65 && !isCritical;
  const autoThresholdTokens = Math.min(
    Math.max(contextWindow - 20_000, Math.floor(contextWindow * 0.45)),
    Math.floor(contextWindow * 0.8)
  );
  const remainingBeforeAuto = Math.max(
    0,
    autoThresholdTokens - contextStatus.contextTokens
  );

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          onClick={onRequestCompact}
          aria-label={`当前上下文占用 ${percent}%，点击填入 /compact 压缩上下文`}
          className={cn(
            "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-md border px-2 font-mono text-xs tabular-nums transition-colors disabled:cursor-not-allowed disabled:opacity-50",
            isCritical
              ? "border-rose-500/45 bg-rose-500/10 text-rose-700 hover:bg-rose-500/15 dark:text-rose-300"
              : isHigh
                ? "border-amber-500/45 bg-amber-500/10 text-amber-700 hover:bg-amber-500/15 dark:text-amber-300"
                : "border-border bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground"
          )}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            aria-hidden="true"
            className="-rotate-90 shrink-0"
          >
            <circle
              cx="8"
              cy="8"
              r={RING_RADIUS}
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              className="opacity-20"
            />
            <circle
              cx="8"
              cy="8"
              r={RING_RADIUS}
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeDasharray={RING_CIRCUMFERENCE}
              strokeDashoffset={dashOffset}
              className="transition-[stroke-dashoffset] duration-300"
            />
          </svg>
          <span>{percent}%</span>
        </button>
      </TooltipTrigger>

      <TooltipContent
        side="top"
        align="end"
        sideOffset={6}
        className="max-w-xs flex-col items-stretch gap-2 rounded-xl border border-border/70 bg-popover px-3.5 py-3 text-popover-foreground shadow-lg [&>svg]:bg-popover [&>svg]:fill-popover"
      >
        <div className="flex items-center justify-between gap-4 border-b border-border/60 pb-1.5 text-xs font-medium text-foreground">
          <span className="inline-flex items-center gap-1.5">
            <Minimize2 className="size-3.5 text-violet-500" />
            <span>上下文窗口占用</span>
          </span>
          <span className="font-mono tabular-nums">{percent}%</span>
        </div>

        <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 font-mono text-xs tabular-nums">
          <span className="text-muted-foreground">当前占用</span>
          <span className="text-right text-foreground">
            {formatExactTokens(contextStatus.contextTokens)} tok
          </span>

          <span className="text-muted-foreground">窗口上限</span>
          <span className="text-right text-foreground/90">
            {formatCompactTokens(contextWindow)} tok
          </span>

          <span className="text-muted-foreground">距自动压缩</span>
          <span className="text-right text-foreground/90">
            {remainingBeforeAuto > 0
              ? `约 ${formatCompactTokens(remainingBeforeAuto)} tok`
              : "已达自动触发线"}
          </span>

          {contextStatus.compactionCount > 0 ? (
            <>
              <span className="text-muted-foreground">已压缩次数</span>
              <span className="text-right text-violet-600 dark:text-violet-400">
                {contextStatus.compactionCount} 次
              </span>
            </>
          ) : null}
        </div>

        <div className="border-t border-border/60 pt-1.5 text-[11px] text-muted-foreground">
          点击可填入 <code className="font-mono text-foreground">/compact</code>{" "}
          手动压缩历史上下文（保留完整聊天记录）
        </div>
      </TooltipContent>
    </Tooltip>
  );
});
