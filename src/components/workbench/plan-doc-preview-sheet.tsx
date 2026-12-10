"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  Check,
  Code2,
  Copy,
  Download,
  Eye,
  FileText,
  PanelRightClose,
  Play,
  RotateCcw,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { MessageResponse } from "@/components/ai-elements/message";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { PlanReviewResumeAction } from "@/hooks/use-workbench-chat";
import { cn } from "@/lib/utils";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

export interface PlanDocPreviewSheetProps {
  threadId: string;
  running: boolean;
  onResumePlanReview: (
    action: PlanReviewResumeAction,
    feedback?: string
  ) => void;
}

/**
 * 右侧内嵌规划文档预览面板（与 `ReviewDiffPanel` 保持完全一致的宽度、背景表面、顶栏与非阻塞分栏交互）。
 */
export const PlanDocPreviewSheet = React.memo(function PlanDocPreviewSheet({
  threadId,
  running,
  onResumePlanReview,
}: PlanDocPreviewSheetProps) {
  const storeApi = useWorkbenchStoreApi();
  const { previewPlanDoc, pendingInterrupt, copiedKey } = useWorkbenchStore(
    useShallow((s) => ({
      previewPlanDoc: s.previewPlanDocByThread[threadId] ?? null,
      pendingInterrupt: s.threadId === threadId ? s.pendingInterrupt : null,
      copiedKey: s.copiedKey,
    }))
  );

  const [viewMode, setViewMode] = useState<"preview" | "source">("preview");
  const [feedback, setFeedback] = useState("");

  const copyKey = `plan-doc-sheet-${threadId}`;
  const copied = copiedKey === copyKey;
  const canReviewInSheet = pendingInterrupt?.kind === "plan_review";

  const handleClose = useCallback(() => {
    storeApi.getState().closePlanDocPreview(threadId);
  }, [storeApi, threadId]);

  useEffect(() => {
    if (!previewPlanDoc) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      storeApi.getState().closePlanDocPreview(threadId);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewPlanDoc, storeApi, threadId]);

  const handleCopy = useCallback(async () => {
    const content =
      storeApi.getState().previewPlanDocByThread[threadId]?.content;
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      storeApi.getState().markCopied(copyKey);
    } catch {
      // 忽略剪贴板权限异常
    }
  }, [copyKey, storeApi, threadId]);

  const handleDownload = useCallback(() => {
    const doc = storeApi.getState().previewPlanDocByThread[threadId];
    if (!doc) return;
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
  }, [storeApi, threadId]);

  const handleApprove = useCallback(() => {
    if (running) return;
    storeApi.getState().closePlanDocPreview(threadId);
    onResumePlanReview("approve_plan");
  }, [onResumePlanReview, running, storeApi, threadId]);

  const handleCancel = useCallback(() => {
    if (running) return;
    storeApi.getState().closePlanDocPreview(threadId);
    onResumePlanReview("cancel_plan");
  }, [onResumePlanReview, running, storeApi, threadId]);

  const handleRevise = useCallback(() => {
    const trimmed = feedback.trim();
    if (!trimmed || running) return;
    setFeedback("");
    storeApi.getState().closePlanDocPreview(threadId);
    onResumePlanReview("revise_plan", trimmed);
  }, [feedback, onResumePlanReview, running, storeApi, threadId]);

  if (!previewPlanDoc) return null;

  return (
    <section
      aria-label={`规划文档预览 ${previewPlanDoc.filename}`}
      className="flex min-h-0 w-full flex-1 flex-col bg-sidebar/50 dark:bg-sidebar/25 lg:w-[var(--diff-panel-width,560px)] lg:flex-none lg:shrink-0"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 px-4 py-3">
        <div className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
          <FileText className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{previewPlanDoc.title || "规划文档"}</span>
          <Badge
            variant="outline"
            className="shrink-0 rounded-md border-border bg-secondary/50 px-2 py-0.5 font-mono text-xs font-normal text-foreground"
          >
            {previewPlanDoc.filename}
          </Badge>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={handleClose}
          title="收起规划文档面板"
          className="text-muted-foreground hover:text-foreground"
          aria-label="收起规划文档面板"
        >
          <PanelRightClose className="size-3.5" />
        </Button>
      </div>

      <div className="flex flex-1 flex-col gap-3 overflow-y-auto p-4">
        {previewPlanDoc.summary ? (
          <p className="text-[13px] leading-relaxed text-muted-foreground">
            {previewPlanDoc.summary}
          </p>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            role="group"
            aria-label="规划文档视图模式"
            className="inline-flex overflow-hidden rounded-md border border-border bg-secondary/50 p-0.5"
          >
            <button
              type="button"
              onClick={() => setViewMode("preview")}
              className={cn(
                "inline-flex h-6 cursor-pointer items-center gap-1 rounded px-2.5 text-xs font-medium transition-colors",
                viewMode === "preview"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <Eye className="size-3.5" />
              渲染预览
            </button>
            <button
              type="button"
              onClick={() => setViewMode("source")}
              className={cn(
                "inline-flex h-6 cursor-pointer items-center gap-1 rounded px-2.5 text-xs font-medium transition-colors",
                viewMode === "source"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              <Code2 className="size-3.5" />
              Markdown 源码
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => void handleCopy()}
              className="h-7 border-border bg-transparent px-2.5 text-xs text-muted-foreground shadow-none hover:bg-accent hover:text-foreground"
            >
              {copied ? (
                <>
                  <Check className="size-3.5 text-foreground" />
                  已复制
                </>
              ) : (
                <>
                  <Copy className="size-3.5" />
                  复制
                </>
              )}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={handleDownload}
              className="h-7 border-border bg-transparent px-2.5 text-xs text-muted-foreground shadow-none hover:bg-accent hover:text-foreground"
            >
              <Download className="size-3.5" />
              下载
            </Button>
          </div>
        </div>

        {!previewPlanDoc.content.trim() ? (
          <div className="rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
            当前规划文档正文为空，可在下方输入修改要求点击「修改规划」重新生成{" "}
            <span className="font-mono text-foreground">implement.md</span>。
          </div>
        ) : viewMode === "preview" ? (
          <div className="rounded-lg border border-border bg-card p-5 text-[15px] leading-relaxed text-foreground">
            <MessageResponse>{previewPlanDoc.content}</MessageResponse>
          </div>
        ) : (
          <pre className="overflow-x-auto rounded-lg border border-border bg-card p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
            {previewPlanDoc.content}
          </pre>
        )}
      </div>

      {canReviewInSheet ? (
        <div className="flex shrink-0 flex-col gap-2.5 border-t border-border bg-background/80 p-4 backdrop-blur-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              disabled={running}
              onClick={handleApprove}
              className="h-9 gap-1.5 text-[13px] font-medium shadow-none"
            >
              <Play className="size-3.5" />
              确认方案并开始实施
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={running}
              onClick={handleCancel}
              className="h-9 gap-1.5 border-border bg-background text-[13px] font-medium text-foreground shadow-none hover:bg-accent hover:text-accent-foreground"
            >
              <Check className="size-4" />
              仅保留文档，暂不实施
            </Button>
          </div>

          <div className="flex gap-2">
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
              placeholder="输入修改建议，让 Agent 重新完善 implement.md..."
              className="h-9 flex-1 bg-background text-sm shadow-none"
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={running || !feedback.trim()}
              onClick={handleRevise}
              className="h-9 shrink-0 gap-1.5 px-3.5 text-[13px] font-medium shadow-none"
            >
              <RotateCcw className="size-3.5" />
              修改规划
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
});
