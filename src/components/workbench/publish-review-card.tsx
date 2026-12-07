"use client";

import React from "react";
import { GitPullRequest } from "lucide-react";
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

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-foreground/25 bg-secondary/40 p-4">
      <div className="space-y-1">
        <div className="flex items-center gap-2 text-xs font-semibold tracking-tight text-foreground">
          <GitPullRequest className="size-3.5" />
          <span>云端改动已就绪 · 请审阅 Diff 并选择交付方式</span>
        </div>
        <div className="font-mono text-[11px] text-muted-foreground">
          {interrupt.repoFullName} ({interrupt.workBranch} →{" "}
          {interrupt.baseBranch})
        </div>
      </div>

      <Input
        type="text"
        value={prTitle}
        disabled={running}
        onChange={(e) => onPrTitleChange(e.target.value)}
        placeholder="Pull Request 标题..."
        className="h-9 bg-background text-xs shadow-none"
      />

      {!hasWriteAccess ? (
        <div className="text-xs text-muted-foreground">
          提示：当前仓库未获得 GitHub App
          写权限授权，请先授权后再创建 PR；也可直接复制下方 Diff。
        </div>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          disabled={running || !canCreatePr}
          onClick={() => onAction("approve_pr")}
          className="h-8 gap-1.5 text-xs font-medium shadow-none"
        >
          <GitPullRequest className="size-3.5" />
          推送分支并创建 PR
        </Button>

        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={running}
          onClick={() => onAction("finish")}
          className="h-8 border-border bg-background text-xs font-medium text-foreground shadow-none hover:bg-accent"
        >
          仅保留 Diff 并销毁沙箱
        </Button>
      </div>

      <div className="flex gap-2 border-t border-border pt-3">
        <Input
          type="text"
          value={reviseFeedback}
          disabled={running}
          onChange={(e) => onReviseFeedbackChange(e.target.value)}
          placeholder="或输入修改意见，让 Agent 在当前沙箱继续修改..."
          className="h-8 flex-1 bg-background text-xs shadow-none"
        />
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={running || !reviseFeedback.trim()}
          onClick={() => onAction("revise")}
          className="h-8 shrink-0 px-3 text-xs font-medium shadow-none"
        >
          继续修改
        </Button>
      </div>
    </div>
  );
});
