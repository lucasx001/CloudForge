"use client";

import React from "react";
import { ExternalLink, GitPullRequest } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { PublishResumeAction } from "@/hooks/use-workbench-chat";
import type { PublishInterruptPayload } from "@/lib/unified-agent/graph";

export interface PublishReviewCardProps {
  interrupt: PublishInterruptPayload;
  hasWriteAccess: boolean;
  running: boolean;
  prTitle: string;
  reviseFeedback: string;
  onPrTitleChange: (value: string) => void;
  onReviseFeedbackChange: (value: string) => void;
  onAction: (action: PublishResumeAction) => void;
}

export const PublishReviewCard = React.memo(function PublishReviewCard({
  interrupt,
  hasWriteAccess,
  running,
  prTitle,
  reviseFeedback,
  onPrTitleChange,
  onReviseFeedbackChange,
  onAction,
}: PublishReviewCardProps) {
  const canCreatePr =
    interrupt.changedFiles.length > 0 || Boolean(interrupt.diff.trim());
  const isUpdatingExistingPr = Boolean(interrupt.existingPrNumber);

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-amber-500/35 bg-amber-500/[0.06] p-4">
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2 text-sm font-semibold tracking-tight text-foreground">
          <span className="flex items-center gap-2">
            <GitPullRequest className="size-4 text-amber-600 dark:text-amber-400" />
            <span>
              {isUpdatingExistingPr
                ? `新改动已就绪 · 审阅后可推送更新到 PR #${interrupt.existingPrNumber}`
                : "云端改动已就绪 · 请审阅 Diff 并选择交付方式"}
            </span>
          </span>
          {interrupt.existingPrUrl && interrupt.existingPrNumber ? (
            <a
              href={interrupt.existingPrUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex shrink-0 items-center gap-1 font-mono text-xs font-normal text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            >
              PR #{interrupt.existingPrNumber}
              <ExternalLink className="size-3.5" />
            </a>
          ) : null}
        </div>
        <div className="font-mono text-xs text-muted-foreground">
          {interrupt.repoFullName} ({interrupt.workBranch} →{" "}
          {interrupt.baseBranch})
        </div>
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            {isUpdatingExistingPr
              ? "Commit Message（AI 按 Angular 规范生成，可手动修改）"
              : "Commit Message / PR 标题（AI 按 Angular 规范生成，可手动修改）"}
          </span>
        </div>
        <Input
          type="text"
          value={prTitle}
          disabled={running}
          onChange={(e) => onPrTitleChange(e.target.value)}
          placeholder="feat(scope): 简述本次改动..."
          className="h-9 bg-background font-mono text-[13px] shadow-none"
        />
      </div>

      {!hasWriteAccess ? (
        <div className="text-[13px] text-muted-foreground">
          提示：当前仓库未获得 GitHub App
          写权限授权，请先授权后再推送 PR；也可直接复制下方 Diff。
        </div>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          disabled={running || !canCreatePr}
          onClick={() => onAction("approve_pr")}
          className="h-9 gap-1.5 text-[13px] font-medium shadow-none"
        >
          <GitPullRequest className="size-4" />
          {isUpdatingExistingPr
            ? `推送新提交更新 PR #${interrupt.existingPrNumber}`
            : "推送分支并创建 PR"}
        </Button>

        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={running}
          onClick={() => onAction("finish")}
          className="h-9 border-border bg-background text-[13px] font-medium text-foreground shadow-none hover:bg-accent hover:text-accent-foreground"
        >
          暂不推送（保留沙箱）
        </Button>
      </div>

      <div className="flex gap-2 border-t border-border pt-3">
        <Input
          type="text"
          value={reviseFeedback}
          disabled={running}
          onChange={(e) => onReviseFeedbackChange(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.nativeEvent.isComposing &&
              !running &&
              reviseFeedback.trim()
            ) {
              e.preventDefault();
              onAction("revise");
            }
          }}
          placeholder="或输入修改意见，让 Agent 在当前沙箱继续修改..."
          className="h-9 flex-1 bg-background text-sm shadow-none"
        />
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={running || !reviseFeedback.trim()}
          onClick={() => onAction("revise")}
          className="h-9 shrink-0 px-3.5 text-[13px] font-medium shadow-none"
        >
          继续修改
        </Button>
      </div>
    </div>
  );
});
