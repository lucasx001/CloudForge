"use client";

import {
  AlertCircle,
  Ban,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Compass,
  Eye,
  Layers,
  Loader2,
  SearchCheck,
  ShieldCheck,
  Wrench,
} from "lucide-react";
import React from "react";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import type { SubagentCardData } from "@/lib/chat/types";
import type { SubagentRole } from "@/lib/code-agent/tools";
import { cn } from "@/lib/utils";
import {
  formatCacheHitRate,
  formatTokensPerSec,
  resolveCacheHitRate,
  resolveOutputTokensPerSec,
} from "@/lib/workbench/usage-format";

const ROLE_META: Record<
  SubagentRole,
  {
    label: string;
    badgeClass: string;
    icon: React.ComponentType<{ className?: string }>;
  }
> = {
  explore: {
    label: "Explore",
    badgeClass:
      "border-cyan-500/35 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300",
    icon: Compass,
  },
  reviewer: {
    label: "Reviewer",
    badgeClass:
      "border-violet-500/35 bg-violet-500/10 text-violet-700 dark:text-violet-300",
    icon: SearchCheck,
  },
  verifier: {
    label: "Verifier",
    badgeClass:
      "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300",
    icon: ShieldCheck,
  },
  coder: {
    label: "Coder",
    badgeClass:
      "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
    icon: Code2,
  },
};

export function formatSubagentDuration(durationMs: number): string {
  if (!durationMs || durationMs < 1000) return "<1s";
  const seconds = Math.round(durationMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

export function getSubagentRoleMeta(role: SubagentRole) {
  return ROLE_META[role] ?? ROLE_META.explore;
}

function SubagentStatusIcon({ status }: { status: SubagentCardData["status"] }) {
  if (status === "running") {
    return <Loader2 className="size-3.5 shrink-0 animate-spin text-cyan-500" />;
  }
  if (status === "queued") {
    return <Clock className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  if (status === "completed") {
    return <Check className="size-3.5 shrink-0 text-emerald-500" />;
  }
  if (status === "aborted") {
    return <Ban className="size-3.5 shrink-0 text-amber-500" />;
  }
  return <AlertCircle className="size-3.5 shrink-0 text-rose-500" />;
}

export interface SubagentCardProps {
  card: SubagentCardData;
  isInspected?: boolean;
  onInspect: (card: SubagentCardData) => void;
}

export const SubagentCard = React.memo(function SubagentCard({
  card,
  isInspected = false,
  onInspect,
}: SubagentCardProps) {
  const roleMeta = getSubagentRoleMeta(card.role);
  const RoleIcon = roleMeta.icon;
  const isRunning = card.status === "running" || card.status === "queued";
  const isError = card.status === "failed";
  const hasPreviewBody = Boolean(card.summary || card.errorText);

  return (
    <Collapsible
      defaultOpen={false}
      className={cn(
        "w-full rounded-lg border bg-card transition-colors",
        isInspected
          ? "border-cyan-500/60 ring-1 ring-cyan-500/25"
          : isError
            ? "border-rose-500/40"
            : isRunning
              ? "border-cyan-500/45"
              : "border-border"
      )}
    >
      <div className="flex items-start justify-between gap-2 px-3.5 py-2.5">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <div className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md border border-border/70 bg-secondary/50">
            <RoleIcon className="size-3.5 text-foreground" />
          </div>

          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <SubagentStatusIcon status={card.status} />
              <span className="truncate text-[13px] font-semibold text-foreground">
                {card.title || "子代理任务"}
              </span>
              <Badge
                variant="outline"
                className={cn(
                  "h-5 rounded px-1.5 font-mono text-[10px] font-medium",
                  roleMeta.badgeClass
                )}
              >
                {roleMeta.label}
              </Badge>
              <Badge
                variant="outline"
                className="h-5 rounded border-border bg-secondary/40 px-1.5 font-mono text-[10px] font-normal text-muted-foreground"
              >
                {card.model}
              </Badge>
              {card.mutated ? (
                <Badge
                  variant="outline"
                  className="h-5 rounded border-emerald-500/35 bg-emerald-500/10 px-1.5 text-[10px] font-normal text-emerald-700 dark:text-emerald-300"
                >
                  已改码
                </Badge>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
              {isRunning ? (
                <Shimmer duration={1.4}>
                  {card.currentAction || "正在隔离上下文中执行子任务..."}
                </Shimmer>
              ) : card.status === "failed" ? (
                <span className="text-rose-600 dark:text-rose-400">
                  {card.errorText || "子代理执行失败"}
                </span>
              ) : card.status === "aborted" ? (
                <span className="text-amber-600 dark:text-amber-400">
                  已中止执行
                </span>
              ) : (
                <span>已完成</span>
              )}

              <span className="inline-flex items-center gap-1 font-mono text-[11px]">
                <Wrench className="size-3" />
                {card.toolCallCount} 次工具
              </span>

              {card.durationMs > 0 ? (
                <span className="font-mono text-[11px]">
                  {formatSubagentDuration(card.durationMs)}
                </span>
              ) : null}

              {!isRunning && card.usage ? (() => {
                const speed = formatTokensPerSec(
                  resolveOutputTokensPerSec(card.usage)
                );
                const cacheRate = formatCacheHitRate(
                  resolveCacheHitRate(card.usage)
                );
                if (!speed && !cacheRate) return null;
                return (
                  <span className="inline-flex items-center gap-2 font-mono text-[11px] tabular-nums">
                    {speed ? <span>{speed}</span> : null}
                    {cacheRate ? (
                      <span className="text-emerald-600 dark:text-emerald-400">
                        缓存 {cacheRate}
                      </span>
                    ) : null}
                  </span>
                );
              })() : null}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => onInspect(card)}
            className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
          >
            <Eye className="size-3.5" />
            <span>查看轨迹</span>
          </Button>
          {hasPreviewBody ? (
            <CollapsibleTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="展开或收起子任务摘要"
                className="size-7 text-muted-foreground hover:text-foreground [&[data-state=open]>svg]:rotate-180"
              >
                <ChevronDown className="size-3.5 transition-transform" />
              </Button>
            </CollapsibleTrigger>
          ) : null}
        </div>
      </div>

      {hasPreviewBody ? (
        <CollapsibleContent className="border-t border-border/70 px-3.5 py-2.5 text-xs leading-relaxed text-muted-foreground">
          {card.errorText ? (
            <div className="whitespace-pre-wrap text-rose-600 dark:text-rose-400">
              {card.errorText}
            </div>
          ) : (
            <div className="line-clamp-6 whitespace-pre-wrap">
              {card.summary}
            </div>
          )}
        </CollapsibleContent>
      ) : null}
    </Collapsible>
  );
});

export interface SubagentGroupCardProps {
  cards: SubagentCardData[];
  inspectedSubagentId?: string | null;
  onInspect: (card: SubagentCardData) => void;
}

export const SubagentGroupCard = React.memo(function SubagentGroupCard({
  cards,
  inspectedSubagentId = null,
  onInspect,
}: SubagentGroupCardProps) {
  const total = cards.length;
  const completedCount = cards.filter((c) => c.status === "completed").length;
  const failedCount = cards.filter((c) => c.status === "failed").length;
  const runningCount = cards.filter(
    (c) => c.status === "running" || c.status === "queued"
  ).length;
  const totalTools = cards.reduce((acc, c) => acc + (c.toolCallCount || 0), 0);
  const maxDurationMs = cards.reduce(
    (acc, c) => Math.max(acc, c.durationMs || 0),
    0
  );

  return (
    <Collapsible
      defaultOpen
      className={cn(
        "w-full overflow-hidden rounded-lg border bg-card",
        runningCount > 0
          ? "border-cyan-500/45"
          : failedCount > 0
            ? "border-rose-500/35"
            : "border-border"
      )}
    >
      <CollapsibleTrigger className="flex w-full cursor-pointer items-center justify-between gap-2 bg-secondary/35 px-3.5 py-2.5 text-left transition-colors hover:bg-secondary/55 [&[data-state=open]>span:last-child>svg]:rotate-180">
        <span className="flex min-w-0 items-center gap-2">
          {runningCount > 0 ? (
            <Loader2 className="size-4 shrink-0 animate-spin text-cyan-500" />
          ) : (
            <Layers className="size-4 shrink-0 text-cyan-600 dark:text-cyan-400" />
          )}
          <span className="truncate text-[13px] font-semibold text-foreground">
            并行子任务协作
          </span>
          <Badge
            variant="outline"
            className="h-5 rounded border-border bg-background px-1.5 font-mono text-[11px] font-normal text-foreground"
          >
            {completedCount}/{total} 已完成
          </Badge>
          {runningCount > 0 ? (
            <Badge
              variant="outline"
              className="h-5 rounded border-cyan-500/35 bg-cyan-500/10 px-1.5 font-mono text-[10px] font-normal text-cyan-700 dark:text-cyan-300"
            >
              {runningCount} 运行中
            </Badge>
          ) : null}
        </span>

        <span className="flex shrink-0 items-center gap-2 font-mono text-[11px] text-muted-foreground">
          <span>{totalTools} 次工具</span>
          {maxDurationMs > 0 ? (
            <span>{formatSubagentDuration(maxDurationMs)}</span>
          ) : null}
          <ChevronDown className="size-4 transition-transform" />
        </span>
      </CollapsibleTrigger>

      <CollapsibleContent className="divide-y divide-border/60 border-t border-border/70">
        {cards.map((card) => {
          const roleMeta = getSubagentRoleMeta(card.role);
          const isRunning =
            card.status === "running" || card.status === "queued";
          const isSelected = inspectedSubagentId === card.subagentId;

          return (
            <button
              key={card.subagentId}
              type="button"
              onClick={() => onInspect(card)}
              className={cn(
                "flex w-full cursor-pointer items-center justify-between gap-3 px-3.5 py-2 text-left transition-colors hover:bg-secondary/45",
                isSelected && "bg-cyan-500/[0.08]"
              )}
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <SubagentStatusIcon status={card.status} />
                <Badge
                  variant="outline"
                  className={cn(
                    "h-5 shrink-0 rounded px-1.5 font-mono text-[10px] font-medium",
                    roleMeta.badgeClass
                  )}
                >
                  {roleMeta.label}
                </Badge>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[13px] font-medium text-foreground">
                      {card.title || "子代理任务"}
                    </span>
                    <span className="hidden shrink-0 font-mono text-[10px] text-muted-foreground sm:inline">
                      {card.model}
                    </span>
                  </div>
                  {isRunning ? (
                    <div className="truncate text-[11px] text-muted-foreground">
                      <Shimmer duration={1.4}>
                        {card.currentAction || "排队/执行中..."}
                      </Shimmer>
                    </div>
                  ) : card.errorText ? (
                    <div className="truncate text-[11px] text-rose-600 dark:text-rose-400">
                      {card.errorText}
                    </div>
                  ) : card.summary ? (
                    <div className="truncate text-[11px] text-muted-foreground">
                      {card.summary}
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] text-muted-foreground">
                <span className="inline-flex items-center gap-0.5">
                  <Bot className="size-3" />
                  {card.toolCallCount}
                </span>
                {card.durationMs > 0 ? (
                  <span>{formatSubagentDuration(card.durationMs)}</span>
                ) : null}
                <ChevronRight className="size-3.5" />
              </div>
            </button>
          );
        })}
      </CollapsibleContent>
    </Collapsible>
  );
});
