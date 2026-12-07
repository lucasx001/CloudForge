"use client";

import React, { useCallback, useState } from "react";
import { Check, FileText, PanelRightOpen, Play, RotateCcw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { PlanReviewResumeAction } from "@/hooks/use-workbench-chat";
import type { PlanDocCardData } from "@/lib/chat/types";
import type { PlanReviewInterruptPayload } from "@/lib/unified-agent/graph";

export interface PlanReviewCardProps {
  interrupt: PlanReviewInterruptPayload;
  running: boolean;
  onPreviewDoc: (doc: PlanDocCardData) => void;
  onAction: (action: PlanReviewResumeAction, feedback?: string) => void;
}

export const PlanReviewCard = React.memo(function PlanReviewCard({
  interrupt,
  running,
  onPreviewDoc,
  onAction,
}: PlanReviewCardProps) {
  const [feedback, setFeedback] = useState("");

  const handlePreview = useCallback(() => {
    onPreviewDoc({
      filename: interrupt.filename,
      title: interrupt.title,
      summary: interrupt.summary,
      content: interrupt.content,
    });
  }, [
    interrupt.content,
    interrupt.filename,
    interrupt.summary,
    interrupt.title,
    onPreviewDoc,
  ]);

  const handleRevise = useCallback(() => {
    const trimmed = feedback.trim();
    if (!trimmed || running) return;
    setFeedback("");
    onAction("revise_plan", trimmed);
  }, [feedback, onAction, running]);

  return (
    <div className="flex w-full flex-col gap-3 rounded-lg border border-foreground/30 bg-secondary/40 p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs font-semibold tracking-tight text-foreground">
            <FileText className="size-3.5" />
            <span>{interrupt.filename} 已生成 · 请审阅规划方案</span>
          </div>
          <div className="text-xs text-muted-foreground">
            {interrupt.summary ||
              "确认无误后将基于该规划文档自动在云端沙箱实施代码改动并验证。"}
          </div>
        </div>
        {interrupt.repoFullName ? (
          <Badge
            variant="outline"
            className="rounded-md border-border bg-background px-2 py-0.5 font-mono text-[10px] font-normal text-muted-foreground"
          >
            {interrupt.repoFullName}
          </Badge>
        ) : null}
      </div>

      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          disabled={running}
          onClick={() => onAction("approve_plan")}
          className="h-8 gap-1.5 text-xs font-medium shadow-none"
        >
          <Play className="size-3" />
          确认方案并开始实施
        </Button>

        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={handlePreview}
          className="h-8 gap-1.5 border-border bg-background text-xs font-medium text-foreground shadow-none hover:bg-accent"
        >
          <PanelRightOpen className="size-3.5" />
          预览 {interrupt.filename}
        </Button>

        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={running}
          onClick={() => onAction("cancel_plan")}
          className="h-8 gap-1.5 border-border bg-background text-xs font-medium text-foreground shadow-none hover:bg-accent"
        >
          <Check className="size-3.5" />
          仅保留文档，暂不实施
        </Button>
      </div>

      <div className="flex gap-2 border-t border-border pt-3">
        <Input
          type="text"
          value={feedback}
          disabled={running}
          onChange={(e) => setFeedback(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              handleRevise();
            }
          }}
          placeholder="对 implement.md 有调整意见？输入修改要求让 Agent 重新完善规划..."
          className="h-8 flex-1 bg-background text-xs shadow-none"
        />
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={running || !feedback.trim()}
          onClick={handleRevise}
          className="h-8 shrink-0 gap-1.5 px-3 text-xs font-medium shadow-none"
        >
          <RotateCcw className="size-3" />
          修改规划
        </Button>
      </div>
    </div>
  );
});
