"use client";

import dynamic from "next/dynamic";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  Columns2,
  Copy,
  FileDiff as FileDiffIcon,
  Rows3,
  WrapText,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type {
  DiffOverflowMode,
  DiffViewStyle,
} from "@/components/workbench/pierre-diff-list";
import type { ChangedFileEntry } from "@/lib/sandbox/types";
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
  <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border p-8 text-center text-xs text-muted-foreground">
    <FileDiffIcon className="size-5 opacity-50" />
    <span>暂无代码变更。云端沙箱中的修改会实时汇总到这里。</span>
  </div>
);

export interface DiffViewerProps {
  changedFiles: ChangedFileEntry[];
  diff: string;
  defaultDiffStyle?: DiffViewStyle;
  defaultOverflow?: DiffOverflowMode;
}

export const DiffViewer = React.memo(function DiffViewer({
  changedFiles,
  diff,
  defaultDiffStyle = "unified",
  defaultOverflow = "scroll",
}: DiffViewerProps) {
  const [diffStyle, setDiffStyle] = useState<DiffViewStyle>(defaultDiffStyle);
  const [overflow, setOverflow] = useState<DiffOverflowMode>(defaultOverflow);
  const [copied, setCopied] = useState(false);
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

  const hasDiffContent = Boolean(diff.trim());

  if (changedFiles.length === 0 && !hasDiffContent) {
    return EMPTY_DIFF_STATE;
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-medium text-foreground">
          {changedFiles.length > 0
            ? `变更文件（${changedFiles.length}）`
            : "代码变更 Diff"}
        </div>

        {hasDiffContent ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <div
              role="group"
              aria-label="Diff 布局模式"
              className="inline-flex overflow-hidden rounded-md border border-border bg-secondary/50 p-0.5"
            >
              <button
                type="button"
                onClick={() => setDiffStyle("unified")}
                className={cn(
                  "inline-flex h-5 cursor-pointer items-center gap-1 rounded px-2 text-[11px] font-medium transition-colors",
                  diffStyle === "unified"
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                <Rows3 className="size-3" />
                Unified
              </button>
              <button
                type="button"
                onClick={() => setDiffStyle("split")}
                className={cn(
                  "inline-flex h-5 cursor-pointer items-center gap-1 rounded px-2 text-[11px] font-medium transition-colors",
                  diffStyle === "split"
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                <Columns2 className="size-3" />
                Split
              </button>
            </div>

            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() =>
                setOverflow((prev) => (prev === "scroll" ? "wrap" : "scroll"))
              }
              className={cn(
                "h-6 border-border bg-transparent px-2 text-[11px] shadow-none hover:bg-accent hover:text-foreground",
                overflow === "wrap"
                  ? "border-foreground/50 text-foreground"
                  : "text-muted-foreground"
              )}
              title="切换自动换行"
            >
              <WrapText className="size-3" />
              换行
            </Button>

            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => void handleCopyPatch()}
              className="h-6 border-border bg-transparent px-2.5 text-[11px] text-muted-foreground shadow-none hover:bg-accent hover:text-foreground"
            >
              {copied ? (
                <>
                  <Check className="size-3 text-foreground" />
                  已复制
                </>
              ) : (
                <>
                  <Copy className="size-3" />
                  复制 Diff
                </>
              )}
            </Button>
          </div>
        ) : null}
      </div>

      {changedFiles.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {changedFiles.map((file) => (
            <Badge
              key={`${file.status}-${file.path}`}
              variant="outline"
              className="gap-1.5 rounded-md border-border bg-secondary/50 px-2 py-0.5 font-mono text-[11px] font-normal text-foreground"
            >
              <span className="font-semibold text-muted-foreground">
                {file.status}
              </span>
              <span>{file.path}</span>
            </Badge>
          ))}
        </div>
      ) : null}

      {hasDiffContent ? (
        <PierreDiffList diff={diff} diffStyle={diffStyle} overflow={overflow} />
      ) : null}
    </div>
  );
});
