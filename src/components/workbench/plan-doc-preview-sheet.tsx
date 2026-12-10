"use client";

import React, { useCallback, useState } from "react";
import {
  Check,
  Code2,
  Copy,
  Download,
  Eye,
  FileText,
  Play,
  RotateCcw,
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { MessageResponse } from "@/components/ai-elements/message";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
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
  const isOpen = Boolean(previewPlanDoc);
  const canReviewInSheet = pendingInterrupt?.kind === "plan_review";

  const handleOpenChange = useCallback(
    (open: boolean) => {
      if (!open) {
        storeApi.getState().closePlanDocPreview(threadId);
      }
    },
    [storeApi, threadId]
  );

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

  return (
    <Sheet open={isOpen} onOpenChange={handleOpenChange}>
      <SheetContent
        side="right"
        className="w-full gap-0 p-0 sm:max-w-2xl lg:max-w-3xl"
      >
        {previewPlanDoc ? (
          <>
            <SheetHeader className="shrink-0 gap-2.5 pr-12">
              <div className="flex flex-wrap items-center gap-2">
                <FileText className="size-4 shrink-0 text-foreground" />
                <Badge
                  variant="outline"
                  className="rounded-sm border-border bg-secondary/60 px-1.5 py-0 font-mono text-[11px] font-medium text-foreground"
                >
                  {previewPlanDoc.filename}
                </Badge>
                <SheetTitle className="min-w-0 flex-1 truncate">
                  {previewPlanDoc.title}
                </SheetTitle>
              </div>

              {previewPlanDoc.summary ? (
                <SheetDescription className="leading-relaxed">
                  {previewPlanDoc.summary}
                </SheetDescription>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                <div className="inline-flex items-center rounded-md border border-border bg-secondary/40 p-0.5">
                  <button
                    type="button"
                    onClick={() => setViewMode("preview")}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1 rounded-sm px-2.5 py-1 text-[11px] font-medium transition-colors",
                      viewMode === "preview"
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    <Eye className="size-3" />
                    渲染预览
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode("source")}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1 rounded-sm px-2.5 py-1 text-[11px] font-medium transition-colors",
                      viewMode === "source"
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    <Code2 className="size-3" />
                    Markdown 源码
                  </button>
                </div>

                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => void handleCopy()}
                    className="h-7 gap-1 border-border bg-background px-2.5 text-[11px] shadow-none"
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
                    variant="outline"
                    size="xs"
                    onClick={handleDownload}
                    className="h-7 gap-1 border-border bg-background px-2.5 text-[11px] shadow-none"
                  >
                    <Download className="size-3" />
                    <span>下载</span>
                  </Button>
                </div>
              </div>
            </SheetHeader>

            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 text-foreground">
              {!previewPlanDoc.content.trim() ? (
                <div className="rounded-lg border border-dashed border-border bg-secondary/30 p-6 text-center text-xs text-muted-foreground">
                  当前规划文档正文为空，可在下方输入修改要求点击「修改规划」重新生成{" "}
                  <span className="font-mono text-foreground">implement.md</span>。
                </div>
              ) : viewMode === "preview" ? (
                <MessageResponse>{previewPlanDoc.content}</MessageResponse>
              ) : (
                <pre className="rounded-lg border border-border bg-secondary/40 p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground">
                  {previewPlanDoc.content}
                </pre>
              )}
            </div>

            {canReviewInSheet ? (
              <SheetFooter className="shrink-0 gap-2.5 bg-secondary/30">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    disabled={running}
                    onClick={handleApprove}
                    className="h-8 gap-1.5 text-xs font-medium shadow-none"
                  >
                    <Play className="size-3" />
                    确认方案并开始实施
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={running}
                    onClick={handleCancel}
                    className="h-8 gap-1.5 border-border bg-background text-xs font-medium text-foreground shadow-none hover:bg-accent hover:text-accent-foreground"
                  >
                    <Check className="size-3.5" />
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
              </SheetFooter>
            ) : null}
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
});
