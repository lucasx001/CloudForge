"use client";

import { parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";
import { FileDiff, type FileDiffOptions } from "@pierre/diffs/react";
import {
  Check,
  ChevronRight,
  Copy,
  SquareArrowRight,
  SquareDot,
  SquareMinus,
  SquarePlus,
} from "lucide-react";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ChangedFileEntry } from "@cloudforge/sandbox/types";
import { cn } from "@/lib/utils";

export type DiffViewStyle = "unified" | "split";
export type DiffOverflowMode = "scroll" | "wrap";
export type DiffChangeKind = "added" | "modified" | "deleted" | "renamed";

export interface DiffFileRowItem {
  key: string;
  path: string;
  prevPath?: string;
  changeKind: DiffChangeKind;
  additions: number;
  deletions: number;
  fileDiff?: FileDiffMetadata;
}

const DIFF_CONTAINER_STYLE = {
  "--diffs-font-size": "13px",
  "--diffs-line-height": "21px",
  "--diffs-gap-block": "0px",
} as React.CSSProperties;

function normalizeFilePath(raw: string): string {
  return raw.trim().replace(/^a\//, "").replace(/^b\//, "").replace(/^\.\//, "");
}

function mapGitStatusToChangeKind(status: string): DiffChangeKind {
  const s = status.trim().toUpperCase();
  if (s.includes("A") || s.includes("?")) return "added";
  if (s.includes("D")) return "deleted";
  if (s.includes("R") || s.includes("C")) return "renamed";
  return "modified";
}

function mapPierreTypeToChangeKind(
  type: FileDiffMetadata["type"]
): DiffChangeKind {
  if (type === "new") return "added";
  if (type === "deleted") return "deleted";
  if (type === "rename-pure" || type === "rename-changed") return "renamed";
  return "modified";
}

function countFileDiffStats(fileDiff: FileDiffMetadata): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const hunk of fileDiff.hunks) {
    additions += hunk.additionLines;
    deletions += hunk.deletionLines;
  }
  return { additions, deletions };
}

export function buildDiffFileItems(
  diff: string,
  changedFiles: ChangedFileEntry[]
): DiffFileRowItem[] {
  const statusByPath = new Map<string, DiffChangeKind>();
  for (const entry of changedFiles) {
    const cleanPath = normalizeFilePath(entry.path);
    if (cleanPath) {
      statusByPath.set(cleanPath, mapGitStatusToChangeKind(entry.status));
    }
  }

  const items: DiffFileRowItem[] = [];
  const seenPaths = new Set<string>();

  if (diff.trim()) {
    const patches = parsePatchFiles(diff);
    const parsedFiles = patches
      .flatMap((patch) => patch.files)
      .filter((file) => Boolean(file.name || file.prevName));

    for (let idx = 0; idx < parsedFiles.length; idx += 1) {
      const fileDiff = parsedFiles[idx];
      const rawPath = fileDiff.name || fileDiff.prevName || "";
      const path = normalizeFilePath(rawPath);
      const prevPath = fileDiff.prevName
        ? normalizeFilePath(fileDiff.prevName)
        : undefined;
      if (!path) continue;

      seenPaths.add(path);
      const { additions, deletions } = countFileDiffStats(fileDiff);
      const pierreKind = mapPierreTypeToChangeKind(fileDiff.type);
      const gitStatusKind = statusByPath.get(path);
      // 当 git add -N 标记新文件时，git status 往往更准确反映新增态
      const changeKind =
        pierreKind === "modified" && gitStatusKind === "added"
          ? "added"
          : pierreKind;

      items.push({
        key: `${prevPath ?? ""}:${path}:${idx}`,
        path,
        prevPath: prevPath && prevPath !== path ? prevPath : undefined,
        changeKind,
        additions,
        deletions,
        fileDiff,
      });
    }
  }

  // 补充仅出现在 git status 中但无文本 hunk 的文件（例如空新建文件、纯重命名或二进制文件）
  for (const entry of changedFiles) {
    const path = normalizeFilePath(entry.path);
    if (!path || seenPaths.has(path)) continue;
    seenPaths.add(path);
    items.push({
      key: `status:${path}`,
      path,
      changeKind: mapGitStatusToChangeKind(entry.status),
      additions: 0,
      deletions: 0,
    });
  }

  // 按文件路径字典序自上而下稳定排列（与主流代码审阅侧边栏视图一致）
  return items.toSorted((a, b) =>
    a.path.localeCompare(b.path, undefined, { sensitivity: "base" })
  );
}

function ChangeKindIcon({ kind }: { kind: DiffChangeKind }) {
  if (kind === "added") {
    return (
      <span title="新增文件" className="inline-flex shrink-0 text-emerald-600 dark:text-emerald-400">
        <SquarePlus className="size-4 stroke-[1.75]" />
      </span>
    );
  }
  if (kind === "deleted") {
    return (
      <span title="删除文件" className="inline-flex shrink-0 text-rose-600 dark:text-rose-400">
        <SquareMinus className="size-4 stroke-[1.75]" />
      </span>
    );
  }
  if (kind === "renamed") {
    return (
      <span title="重命名 / 移动文件" className="inline-flex shrink-0 text-amber-600 dark:text-amber-400">
        <SquareArrowRight className="size-4 stroke-[1.75]" />
      </span>
    );
  }
  return (
    <span title="修改文件" className="inline-flex shrink-0 text-blue-600 dark:text-blue-400">
      <SquareDot className="size-4 stroke-[1.75]" />
    </span>
  );
}

interface DiffFileAccordionItemProps {
  item: DiffFileRowItem;
  expanded: boolean;
  copiedPath: boolean;
  baseOptions: FileDiffOptions<undefined, undefined>;
  onToggleExpand: (fileKey: string) => void;
  onCopyPath: (path: string) => void;
}

const DiffFileAccordionItem = React.memo(function DiffFileAccordionItem({
  item,
  expanded,
  copiedPath,
  baseOptions,
  onToggleExpand,
  onCopyPath,
}: DiffFileAccordionItemProps) {
  const handleToggle = useCallback(() => {
    onToggleExpand(item.key);
  }, [item.key, onToggleExpand]);

  const handleCopy = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation();
      onCopyPath(item.path);
    },
    [item.path, onCopyPath]
  );

  const handleRowKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        onToggleExpand(item.key);
      }
    },
    [item.key, onToggleExpand]
  );

  return (
    <div className="bg-card">
      <div
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={handleToggle}
        onKeyDown={handleRowKeyDown}
        className={cn(
          "group/diff-row flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left transition-colors select-none hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:outline-none",
          expanded &&
            "sticky top-0 z-10 border-b border-border/70 bg-card/95 backdrop-blur-xs"
        )}
      >
        <ChevronRight
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
            expanded && "rotate-90 text-foreground"
          )}
        />

        <ChangeKindIcon kind={item.changeKind} />

        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span
            className="truncate text-[13px] font-medium text-foreground"
            title={
              item.prevPath ? `${item.prevPath} → ${item.path}` : item.path
            }
          >
            {item.prevPath ? (
              <>
                <span className="text-muted-foreground">{item.prevPath}</span>
                <span className="mx-1 text-muted-foreground">→</span>
                <span>{item.path}</span>
              </>
            ) : (
              item.path
            )}
          </span>

          <button
            type="button"
            onClick={handleCopy}
            title={copiedPath ? "已复制路径" : "复制文件路径"}
            aria-label={`复制路径 ${item.path}`}
            className={cn(
              "inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground transition-opacity hover:bg-accent hover:text-foreground",
              expanded || copiedPath
                ? "opacity-80 hover:opacity-100"
                : "opacity-0 group-hover/diff-row:opacity-100 focus-visible:opacity-100"
            )}
          >
            {copiedPath ? (
              <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" />
            ) : (
              <Copy className="size-3.5" />
            )}
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-2.5 pl-2 font-mono text-xs tabular-nums">
          <span className="min-w-10 text-right font-medium text-emerald-600 dark:text-emerald-400">
            +{item.additions}
          </span>
          <span className="min-w-8 text-right font-medium text-rose-600 dark:text-rose-400">
            -{item.deletions}
          </span>
        </div>
      </div>

      {expanded ? (
        <div className="overflow-x-auto bg-background">
          {item.fileDiff && item.fileDiff.hunks.length > 0 ? (
            <FileDiff
              fileDiff={item.fileDiff}
              options={baseOptions}
              style={DIFF_CONTAINER_STYLE}
            />
          ) : (
            <div className="px-4 py-3 text-xs text-muted-foreground">
              {item.changeKind === "renamed"
                ? "仅文件重命名/移动，内容无变更。"
                : "该文件暂无可展示的文本行变更（可能为空文件、权限变更或二进制文件）。"}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
});

export interface PierreDiffListProps {
  diff: string;
  changedFiles: ChangedFileEntry[];
  diffStyle: DiffViewStyle;
  overflow: DiffOverflowMode;
  expandCommand?: { action: "expand" | "collapse"; seq: number } | null;
  onStatsChange?: (stats: {
    fileCount: number;
    additions: number;
    deletions: number;
    expandedCount: number;
  }) => void;
}

export const PierreDiffList = React.memo(function PierreDiffList({
  diff,
  changedFiles,
  diffStyle,
  overflow,
  expandCommand,
  onStatsChange,
}: PierreDiffListProps) {
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [isDark, setIsDark] = useState(() =>
    typeof document !== "undefined"
      ? document.documentElement.classList.contains("dark")
      : false
  );

  useEffect(() => {
    const root = document.documentElement;
    const sync = () => setIsDark(root.classList.contains("dark"));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const fileItems = useMemo(
    () => buildDiffFileItems(diff, changedFiles),
    [diff, changedFiles]
  );

  // 响应顶部工具栏「全部展开 / 全部折叠」指令
  useEffect(() => {
    if (!expandCommand) return;
    if (expandCommand.action === "expand") {
      setExpandedKeys(new Set(fileItems.map((item) => item.key)));
    } else {
      setExpandedKeys(new Set());
    }
  }, [expandCommand, fileItems]);

  // 汇总总文件数、总增删行数与当前展开数同步给顶部工具栏
  const aggregateStats = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    let expandedCount = 0;
    for (const item of fileItems) {
      additions += item.additions;
      deletions += item.deletions;
      if (expandedKeys.has(item.key)) {
        expandedCount += 1;
      }
    }
    return {
      fileCount: fileItems.length,
      additions,
      deletions,
      expandedCount,
    };
  }, [expandedKeys, fileItems]);

  useEffect(() => {
    onStatsChange?.(aggregateStats);
  }, [aggregateStats, onStatsChange]);

  const baseOptions = useMemo<FileDiffOptions<undefined, undefined>>(
    () => ({
      theme: isDark ? "pierre-dark" : "pierre-light",
      themeType: isDark ? "dark" : "light",
      diffStyle,
      overflow,
      disableFileHeader: true,
      diffIndicators: "none",
      lineDiffType: "word-alt",
      hunkSeparators: "line-info",
    }),
    [diffStyle, isDark, overflow]
  );

  const handleToggleExpand = useCallback((fileKey: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(fileKey)) {
        next.delete(fileKey);
      } else {
        next.add(fileKey);
      }
      return next;
    });
  }, []);

  const handleCopyPath = useCallback(async (path: string) => {
    try {
      await navigator.clipboard.writeText(path);
      setCopiedPath(path);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedPath(null);
      }, 1800);
    } catch {
      // 忽略剪贴板权限异常
    }
  }, []);

  if (fileItems.length === 0) {
    if (!diff.trim()) return null;
    return (
      <pre className="overflow-x-auto rounded-lg border border-border bg-secondary/40 p-3 font-mono text-xs leading-relaxed whitespace-pre text-foreground">
        {diff}
      </pre>
    );
  }

  return (
    <div className="divide-y divide-border/60 overflow-clip rounded-lg border border-border bg-card">
      {fileItems.map((item) => (
        <DiffFileAccordionItem
          key={item.key}
          item={item}
          expanded={expandedKeys.has(item.key)}
          copiedPath={copiedPath === item.path}
          baseOptions={baseOptions}
          onToggleExpand={handleToggleExpand}
          onCopyPath={handleCopyPath}
        />
      ))}
    </div>
  );
});
