"use client";

import {
  ChevronDown,
  FileCode2,
  FilePenLine,
  Info,
  Minimize2,
  Sparkles,
} from "lucide-react";
import React from "react";
import { MessageResponse } from "@/components/ai-elements/message";
import { Badge } from "@/components/ui/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import type { CompactionCardData } from "@/lib/chat/types";
import { cn } from "@/lib/utils";
import {
  formatCompactTokens,
  formatExactTokens,
} from "@/lib/workbench/usage-format";

export interface CompactionCardProps {
  data: CompactionCardData;
}

const TRIGGER_META: Record<
  CompactionCardData["trigger"],
  { label: string; badgeClassName: string }
> = {
  manual: {
    label: "手动 /compact",
    badgeClassName:
      "border-violet-500/35 bg-violet-500/10 text-violet-700 dark:text-violet-300",
  },
  auto: {
    label: "自动高水位压缩",
    badgeClassName:
      "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  },
  overflow: {
    label: "溢出紧急恢复",
    badgeClassName:
      "border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300",
  },
};

export const CompactionCard = React.memo(function CompactionCard({
  data,
}: CompactionCardProps) {
  if (data.skipped) {
    return (
      <div className="flex w-full items-center justify-between gap-2 rounded-lg border border-border/80 bg-secondary/35 px-3.5 py-2.5 text-[13px] text-muted-foreground">
        <div className="flex min-w-0 items-center gap-2">
          <Info className="size-4 shrink-0 text-foreground/75" />
          <span className="truncate">
            {data.skipReason || "当前上下文占用较低，暂无需压缩。"}
          </span>
        </div>
        <span className="shrink-0 font-mono text-xs tabular-nums">
          {formatCompactTokens(data.tokensBefore)} /{" "}
          {formatCompactTokens(data.contextWindow)} tok
        </span>
      </div>
    );
  }

  const triggerMeta = TRIGGER_META[data.trigger] ?? TRIGGER_META.manual;
  const savedTokens = Math.max(0, data.tokensBefore - data.tokensAfter);
  const savedPercent =
    data.tokensBefore > 0
      ? Math.max(0, Math.round((savedTokens / data.tokensBefore) * 100))
      : 0;
  const hasFiles =
    data.modifiedFiles.length > 0 || data.readFiles.length > 0;

  return (
    <Collapsible
      defaultOpen={false}
      className="w-full rounded-lg border border-violet-500/30 bg-violet-500/[0.04] text-[13px] dark:bg-violet-500/[0.07]"
    >
      <CollapsibleTrigger className="flex w-full cursor-pointer items-center justify-between gap-2 px-3.5 py-2.5 text-left select-none [&[data-state=open]>span:last-child>svg]:rotate-180">
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          <Minimize2 className="size-4 shrink-0 text-violet-600 dark:text-violet-400" />
          <span className="font-medium text-foreground">
            上下文已压缩
            {data.compactionCount > 1 ? ` #${data.compactionCount}` : ""}
          </span>
          <Badge
            variant="outline"
            className={cn(
              "rounded-md px-1.5 py-0 text-[11px] font-normal",
              triggerMeta.badgeClassName
            )}
          >
            {triggerMeta.label}
          </Badge>
        </span>

        <span className="flex shrink-0 items-center gap-2">
          <span
            title={`压缩前 ${formatExactTokens(data.tokensBefore)} tok → 压缩后 ${formatExactTokens(data.tokensAfter)} tok`}
            className="font-mono text-xs text-muted-foreground tabular-nums"
          >
            {formatCompactTokens(data.tokensBefore)} →{" "}
            <span className="font-medium text-foreground">
              {formatCompactTokens(data.tokensAfter)}
            </span>{" "}
            tok
            {savedPercent > 0 ? (
              <span className="ml-1 text-emerald-600 dark:text-emerald-400">
                (-{savedPercent}%)
              </span>
            ) : null}
          </span>
          <ChevronDown className="size-4 text-muted-foreground transition-transform" />
        </span>
      </CollapsibleTrigger>

      <CollapsibleContent className="space-y-3 border-t border-violet-500/20 px-3.5 py-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>
            已摘要{" "}
            <strong className="font-mono text-foreground">
              {data.compactedMessageCount}
            </strong>{" "}
            条旧消息，原样保留最近{" "}
            <strong className="font-mono text-foreground">
              {data.keptMessageCount}
            </strong>{" "}
            条原文
          </span>
          <span>·</span>
          <span>仓库规范、计划进度与附件清单已自动重注水</span>
        </div>

        {data.focusInstruction ? (
          <div className="flex items-start gap-2 rounded-md border border-violet-500/25 bg-background/70 px-2.5 py-2 text-xs">
            <Sparkles className="mt-0.5 size-3.5 shrink-0 text-violet-500" />
            <div className="min-w-0">
              <span className="font-medium text-foreground">保留重点：</span>
              <span className="text-muted-foreground">
                {data.focusInstruction}
              </span>
            </div>
          </div>
        ) : null}

        {hasFiles ? (
          <div className="space-y-1.5">
            {data.modifiedFiles.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                  <FilePenLine className="size-3 text-emerald-600 dark:text-emerald-400" />
                  已修改 ({data.modifiedFiles.length})
                </span>
                {data.modifiedFiles.slice(0, 12).map((path) => (
                  <code
                    key={`mod-${path}`}
                    className="rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[11px] text-emerald-700 dark:text-emerald-300"
                  >
                    {path}
                  </code>
                ))}
                {data.modifiedFiles.length > 12 ? (
                  <span className="text-[11px] text-muted-foreground">
                    +{data.modifiedFiles.length - 12}
                  </span>
                ) : null}
              </div>
            ) : null}

            {data.readFiles.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                  <FileCode2 className="size-3 text-sky-600 dark:text-sky-400" />
                  已读取 ({data.readFiles.length})
                </span>
                {data.readFiles.slice(0, 10).map((path) => (
                  <code
                    key={`read-${path}`}
                    className="rounded border border-border bg-background/70 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                  >
                    {path}
                  </code>
                ))}
                {data.readFiles.length > 10 ? (
                  <span className="text-[11px] text-muted-foreground">
                    +{data.readFiles.length - 10}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {data.summary ? (
          <div className="max-h-72 overflow-y-auto rounded-md border border-border/70 bg-background/80 px-3 py-2.5 text-xs leading-relaxed text-foreground">
            <MessageResponse isAnimating={false}>
              {data.summary}
            </MessageResponse>
          </div>
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  );
});
