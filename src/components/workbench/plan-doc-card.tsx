"use client";

import React, { useCallback, useMemo } from "react";
import {
  Check,
  Copy,
  Download,
  FileText,
  PanelRightOpen,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { PlanDocCardData } from "@/lib/chat/types";

export interface PlanDocCardProps {
  doc: PlanDocCardData;
  copied: boolean;
  onCopy: () => void;
  onPreview: (doc: PlanDocCardData) => void;
}

export const PlanDocCard = React.memo(function PlanDocCard({
  doc,
  copied,
  onCopy,
  onPreview,
}: PlanDocCardProps) {
  const lineCount = useMemo(
    () => (doc.content ? doc.content.split(/\r?\n/).length : 0),
    [doc.content]
  );

  const handleDownload = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      const blob = new Blob([doc.content], {
        type: "text/markdown;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = doc.filename || "implement.md";
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    },
    [doc.content, doc.filename]
  );

  const handleCopyClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      onCopy();
    },
    [onCopy]
  );

  const handleOpenPreview = useCallback(() => {
    onPreview(doc);
  }, [doc, onPreview]);

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={handleOpenPreview}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          handleOpenPreview();
        }
      }}
      className="group w-full cursor-pointer overflow-hidden rounded-lg border border-foreground/25 bg-card transition-colors hover:border-foreground/50 hover:bg-secondary/25"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-secondary/60 text-foreground">
            <FileText className="size-4" />
          </div>
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                variant="outline"
                className="rounded-sm border-border bg-background px-1.5 py-0 font-mono text-[11px] font-medium text-foreground"
              >
                {doc.filename}
              </Badge>
              <span className="truncate text-xs font-semibold text-foreground">
                {doc.title}
              </span>
            </div>
            <div className="truncate text-[11px] text-muted-foreground">
              {doc.summary || "点击打开侧边栏实时预览完整规划文档"}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="secondary"
            size="xs"
            onClick={(e) => {
              e.stopPropagation();
              handleOpenPreview();
            }}
            className="h-7 gap-1 px-2.5 text-[11px] font-medium shadow-none"
          >
            <PanelRightOpen className="size-3" />
            <span>预览</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={handleCopyClick}
            className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
          >
            {copied ? (
              <Check className="size-3 text-emerald-500" />
            ) : (
              <Copy className="size-3" />
            )}
            <span>{copied ? "已复制" : "复制"}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={handleDownload}
            className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
          >
            <Download className="size-3" />
            <span>下载</span>
          </Button>
        </div>
      </div>

      <div className="flex items-center justify-between border-t border-border/80 bg-secondary/20 px-4 py-1.5 text-[11px] text-muted-foreground">
        <span>点击卡片在右侧抽屉中实时预览文档</span>
        <span className="font-mono">{lineCount} 行</span>
      </div>
    </div>
  );
});
