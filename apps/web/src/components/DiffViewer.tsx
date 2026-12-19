"use client";

import {
  Check,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  Copy,
  FileDiff as FileDiffIcon,
  Rows3,
  WrapText,
} from "lucide-react";
import dynamic from "next/dynamic";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type {
  DiffOverflowMode,
  DiffViewStyle,
} from "@/components/workbench/pierre-diff-list";
import type { ChangedFileEntry } from "@cloudforge/sandbox/types";
import { cn } from "@/lib/utils";

const DIFF_LOADING_SKELETON = (
  <div className="rounded-lg border border-border bg-secondary/40 p-4 text-xs text-muted-foreground">
    正在加载 Diff 视图...
  </div>
);

// 按需懒加载 @pierre/diffs（含 Shiki 语法高亮与词级 Diff），避免空态首屏打包开销（bundle-dynamic-imports）
const PierreDiffList = dynamic(
  () =>
    import("@/components/workbench/pierre-diff-list").then(
      (m) => m.PierreDiffList
    ),
  {
    ssr: false,
    loading: () => DIFF_LOADING_SKELETON,
  }
);

const EMPTY_DIFF_STATE = (
  <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
    <FileDiffIcon className="size-5 opacity-50" />
    <span>暂无代码变更。云端沙箱中的修改会实时汇总到这里。</span>
  </div>
);

export interface DiffViewerProps {
  changedFiles: ChangedFileEntry[];
  diff: string;
  defaultDiffStyle?: DiffViewStyle;
  defaultOverflow?: DiffOverflowMode;
  emptyState?: React.ReactNode;
}

export const DiffViewer = React.memo(function DiffViewer({
  changedFiles,
  diff,
  defaultDiffStyle = "unified",
  defaultOverflow = "scroll",
  emptyState,
}: DiffViewerProps) {
  const [diffStyle, setDiffStyle] = useState<DiffViewStyle>(defaultDiffStyle);
  const [overflow, setOverflow] = useState<DiffOverflowMode>(defaultOverflow);
  const [copied, setCopied] = useState(false);
  const [expandCommand, setExpandCommand] = useState<{
    action: "expand" | "collapse";
    seq: number;
  } | null>(null);
  const [stats, setStats] = useState({
    fileCount: changedFiles.length,
    additions: 0,
    deletions: 0,
    expandedCount: 0,
  });
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyPatch = useCallback(async () => {
    if (!diff) return;
    try {
      await navigator.clipboard.writeText(diff);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1800);
    } catch {
      // 忽略剪贴板异常
    }
  }, [diff]);

  const handleStatsChange = useCallback(
    (next: {
      fileCount: number;
      additions: number;
      deletions: number;
      expandedCount: number;
    }) => {
      setStats((prev) =>
        prev.fileCount === next.fileCount &&
        prev.additions === next.additions &&
        prev.deletions === next.deletions &&
        prev.expandedCount === next.expandedCount
          ? prev
          : next
      );
    },
    []
  );

  const hasAllExpanded =
    stats.fileCount > 0 && stats.expandedCount === stats.fileCount;

  const handleToggleExpandAll = useCallback(() => {
    setExpandCommand((prev) => ({
      action: hasAllExpanded ? "collapse" : "expand",
      seq: (prev?.seq ?? 0) + 1,
    }));
  }, [hasAllExpanded]);

  const hasDiffContent = Boolean(diff.trim());

  if (changedFiles.length === 0 && !hasDiffContent) {
    return emptyState ? <>{emptyState}</> : EMPTY_DIFF_STATE;
  }

  const displayFileCount = Math.max(stats.fileCount, changedFiles.length);

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs">
          <span className="font-medium text-foreground">
            变更文件 ({displayFileCount})
          </span>
          {stats.additions > 0 || stats.deletions > 0 ? (
            <span className="flex items-center gap-1.5 font-mono tabular-nums">
              <span className="font-medium text-emerald-600 dark:text-emerald-400">
                +{stats.additions}
              </span>
              <span className="font-medium text-rose-600 dark:text-rose-400">
                -{stats.deletions}
              </span>
            </span>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {displayFileCount > 0 ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={handleToggleExpandAll}
              className="h-7 border-border bg-transparent px-2 text-xs text-muted-foreground shadow-none hover:bg-accent hover:text-foreground"
              title={hasAllExpanded ? "折叠全部文件" : "展开全部文件"}
            >
              {hasAllExpanded ? (
                <>
                  <ChevronsDownUp className="size-3.5" />
                  全部折叠
                </>
              ) : (
                <>
                  <ChevronsUpDown className="size-3.5" />
                  全部展开
                </>
              )}
            </Button>
          ) : null}

          {hasDiffContent ? (
            <>
              <div
                role="group"
                aria-label="Diff 布局模式"
                className="inline-flex overflow-hidden rounded-md border border-border bg-secondary/50 p-0.5"
              >
                <button
                  type="button"
                  onClick={() => setDiffStyle("unified")}
                  className={cn(
                    "inline-flex h-6 cursor-pointer items-center gap-1 rounded px-2 text-xs font-medium transition-colors",
                    diffStyle === "unified"
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  <Rows3 className="size-3.5" />
                  Unified
                </button>
                <button
                  type="button"
                  onClick={() => setDiffStyle("split")}
                  className={cn(
                    "inline-flex h-6 cursor-pointer items-center gap-1 rounded px-2 text-xs font-medium transition-colors",
                    diffStyle === "split"
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  <Columns2 className="size-3.5" />
                  Split
                </button>
              </div>

              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() =>
                  setOverflow((prev) =>
                    prev === "scroll" ? "wrap" : "scroll"
                  )
                }
                className={cn(
                  "h-7 border-border bg-transparent px-2 text-xs shadow-none hover:bg-accent hover:text-foreground",
                  overflow === "wrap"
                    ? "border-foreground/50 text-foreground"
                    : "text-muted-foreground"
                )}
                title="切换自动换行"
              >
                <WrapText className="size-3.5" />
                换行
              </Button>

              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() => void handleCopyPatch()}
                className="h-7 border-border bg-transparent px-2 text-xs text-muted-foreground shadow-none hover:bg-accent hover:text-foreground"
              >
                {copied ? (
                  <>
                    <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                    已复制
                  </>
                ) : (
                  <>
                    <Copy className="size-3.5" />
                    复制 Diff
                  </>
                )}
              </Button>
            </>
          ) : null}
        </div>
      </div>

      <PierreDiffList
        diff={diff}
        changedFiles={changedFiles}
        diffStyle={diffStyle}
        overflow={overflow}
        expandCommand={expandCommand}
        onStatsChange={handleStatsChange}
      />
    </div>
  );
});
