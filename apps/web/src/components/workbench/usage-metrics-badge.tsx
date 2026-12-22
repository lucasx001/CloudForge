"use client";

import { Database, Gauge } from "lucide-react";
import React from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { UsageInfo } from "@/lib/chat/types";
import { cn } from "@/lib/utils";
import {
  formatCacheHitRate,
  formatCompactTokens,
  formatExactTokens,
  formatMetricDuration,
  formatTokensPerSec,
  resolveCacheHitRate,
  resolveOutputTokensPerSec,
} from "@/lib/workbench/usage-format";

export interface UsageMetricsInlineProps {
  usage: UsageInfo;
  modelLabel?: string;
  compact?: boolean;
  isLive?: boolean;
  /** 若提供全会话累计缓存统计，则优先展示全会话口径，与右上角会话卡片保持一致 */
  sessionCacheHitRate?: number;
  sessionCachedInputTokens?: number;
  sessionCacheMissInputTokens?: number;
  className?: string;
}

export const UsageMetricsInline = React.memo(function UsageMetricsInline({
  usage,
  modelLabel,
  compact = false,
  isLive = false,
  sessionCacheHitRate,
  sessionCachedInputTokens,
  sessionCacheMissInputTokens,
  className,
}: UsageMetricsInlineProps) {
  const hasSessionCacheOverride =
    typeof sessionCacheHitRate === "number" &&
    Number.isFinite(sessionCacheHitRate) &&
    sessionCacheHitRate >= 0;
  const cacheHitRate = hasSessionCacheOverride
    ? Math.min(1, sessionCacheHitRate)
    : resolveCacheHitRate(usage);
  const outputTokensPerSec = resolveOutputTokensPerSec(usage);
  const cacheRateLabel = formatCacheHitRate(cacheHitRate);
  const speedLabel = formatTokensPerSec(outputTokensPerSec);
  const ttftLabel = formatMetricDuration(usage.ttftMs);
  const genDurationLabel = formatMetricDuration(usage.generationDurationMs);
  const llmDurationLabel = formatMetricDuration(usage.llmTotalDurationMs);

  const isHighCacheHit = cacheHitRate !== undefined && cacheHitRate >= 0.7;
  const cachedTokens = hasSessionCacheOverride
    ? Math.max(0, Math.floor(sessionCachedInputTokens ?? 0))
    : (usage.cachedInputTokens ?? 0);
  const cacheMissTokens = hasSessionCacheOverride
    ? Math.max(0, Math.floor(sessionCacheMissInputTokens ?? 0))
    : (usage.cacheMissInputTokens ??
      Math.max(0, usage.inputTokens - cachedTokens));
  const hasSubagentBreakdown =
    (usage.subagentInputTokens ?? 0) > 0 ||
    (usage.subagentOutputTokens ?? 0) > 0;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div
          tabIndex={0}
          className={cn(
            "inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded font-mono text-[13px] text-muted-foreground tabular-nums transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
            className
          )}
        >
          {modelLabel ? <span>{modelLabel}</span> : null}

          {speedLabel ? (
            <>
              {modelLabel ? <span className="opacity-45">·</span> : null}
              <span className="inline-flex items-center gap-1 text-foreground/85">
                <Gauge className="size-3.5 shrink-0 text-sky-500 dark:text-sky-400" />
                <span>{speedLabel}</span>
              </span>
            </>
          ) : null}

          {cacheRateLabel ? (
            <>
              {modelLabel || speedLabel ? (
                <span className="opacity-45">·</span>
              ) : null}
              <span
                className={cn(
                  "inline-flex items-center gap-1",
                  isHighCacheHit
                    ? "text-emerald-600 dark:text-emerald-400"
                    : "text-foreground/80"
                )}
              >
                <Database className="size-3.5 shrink-0" />
                <span>缓存 {cacheRateLabel}</span>
              </span>
            </>
          ) : null}

          {modelLabel || speedLabel || cacheRateLabel ? (
            <span className="opacity-45">·</span>
          ) : null}

          {compact ? (
            <span>{formatCompactTokens(usage.totalTokens)} tok</span>
          ) : (
            <span>
              {formatCompactTokens(usage.inputTokens)} in /{" "}
              {formatCompactTokens(usage.outputTokens)} out
            </span>
          )}

          {isLive ? (
            <span className="inline-flex items-center gap-1 text-xs text-muted-foreground/80">
              <span className="size-1.5 animate-pulse rounded-full bg-sky-500" />
              实时
            </span>
          ) : null}
        </div>
      </TooltipTrigger>

      <TooltipContent
        side="top"
        align="start"
        sideOffset={6}
        className="max-w-sm flex-col items-stretch gap-2 rounded-xl border border-border/70 bg-popover px-3.5 py-3 text-popover-foreground shadow-lg [&>svg]:bg-popover [&>svg]:fill-popover"
      >
        <div className="flex items-center justify-between gap-4 border-b border-border/60 pb-1.5 text-[13px] font-medium text-foreground">
          <span>{modelLabel ? `${modelLabel} · 推理统计` : "推理统计"}</span>
          {usage.llmCallCount && usage.llmCallCount > 0 ? (
            <span className="font-mono text-xs text-muted-foreground">
              {usage.llmCallCount} 次调用
            </span>
          ) : null}
        </div>

        <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 font-mono text-[13px] tabular-nums">
          {speedLabel ? (
            <>
              <span className="text-muted-foreground">输出速率</span>
              <span className="text-right font-medium text-foreground">
                {speedLabel}
              </span>
            </>
          ) : null}

          {ttftLabel ? (
            <>
              <span className="text-muted-foreground">首字延迟</span>
              <span className="text-right text-foreground/90">{ttftLabel}</span>
            </>
          ) : null}

          {genDurationLabel ? (
            <>
              <span className="text-muted-foreground">纯解码耗时</span>
              <span className="text-right text-foreground/90">
                {genDurationLabel}
                {llmDurationLabel && llmDurationLabel !== genDurationLabel
                  ? ` (总 ${llmDurationLabel})`
                  : ""}
              </span>
            </>
          ) : null}

          {cacheRateLabel ? (
            <>
              <span className="text-muted-foreground">
                {hasSessionCacheOverride ? "全会话缓存命中" : "缓存命中率"}
              </span>
              <span
                className={cn(
                  "text-right font-medium",
                  isHighCacheHit
                    ? "text-emerald-600 dark:text-emerald-400"
                    : "text-foreground"
                )}
              >
                {cacheRateLabel}
              </span>
              <span className="text-muted-foreground">
                {hasSessionCacheOverride ? "全会话缓存明细" : "缓存明细"}
              </span>
              <span className="text-right text-foreground/90">
                命中 {formatExactTokens(cachedTokens)} / 未命中{" "}
                {formatExactTokens(cacheMissTokens)}
              </span>
            </>
          ) : null}

          {usage.cacheCreationInputTokens && usage.cacheCreationInputTokens > 0 ? (
            <>
              <span className="text-muted-foreground">缓存写入</span>
              <span className="text-right text-foreground/90">
                {formatExactTokens(usage.cacheCreationInputTokens)}
              </span>
            </>
          ) : null}

          <span className="text-muted-foreground">Token 消耗</span>
          <span className="text-right text-foreground/90">
            {formatExactTokens(usage.inputTokens)} in /{" "}
            {formatExactTokens(usage.outputTokens)} out
          </span>

          <span className="text-muted-foreground">总计</span>
          <span className="text-right font-medium text-foreground">
            {formatExactTokens(usage.totalTokens)} tok
          </span>

          {hasSubagentBreakdown ? (
            <>
              <span className="text-muted-foreground">含子代理</span>
              <span className="text-right text-muted-foreground">
                {formatCompactTokens(usage.subagentInputTokens ?? 0)} in /{" "}
                {formatCompactTokens(usage.subagentOutputTokens ?? 0)} out
              </span>
            </>
          ) : null}
        </div>
      </TooltipContent>
    </Tooltip>
  );
});
