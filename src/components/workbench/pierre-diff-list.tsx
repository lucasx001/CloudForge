"use client";

import { parsePatchFiles, type FileDiffMetadata } from "@pierre/diffs";
import { FileDiff, type FileDiffOptions } from "@pierre/diffs/react";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

export type DiffViewStyle = "unified" | "split";
export type DiffOverflowMode = "scroll" | "wrap";

const DIFF_CONTAINER_STYLE = {
  "--diffs-font-size": "13.5px",
  "--diffs-line-height": "21px",
  "--diffs-gap-block": "6px",
} as React.CSSProperties;

interface CollapsiblePierreFileDiffProps {
  fileDiff: FileDiffMetadata;
  fileKey: string;
  collapsed: boolean;
  baseOptions: FileDiffOptions<undefined, undefined>;
  onToggleCollapse: (fileKey: string) => void;
}

const CollapsiblePierreFileDiff = React.memo(
  function CollapsiblePierreFileDiff({
    fileDiff,
    fileKey,
    collapsed,
    baseOptions,
    onToggleCollapse,
  }: CollapsiblePierreFileDiffProps) {
    const options = useMemo<FileDiffOptions<undefined, undefined>>(
      () => ({
        ...baseOptions,
        collapsed,
      }),
      [baseOptions, collapsed]
    );

    const renderHeaderPrefix = useCallback(
      () => (
        <button
          type="button"
          onClick={() => onToggleCollapse(fileKey)}
          aria-label={collapsed ? "展开文件 Diff" : "折叠文件 Diff"}
          className="inline-flex size-5 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          {collapsed ? (
            <ChevronRight className="size-3.5" />
          ) : (
            <ChevronDown className="size-3.5" />
          )}
        </button>
      ),
      [collapsed, fileKey, onToggleCollapse]
    );

    return (
      <div className="overflow-hidden rounded-lg border border-border bg-card">
        <FileDiff
          fileDiff={fileDiff}
          options={options}
          style={DIFF_CONTAINER_STYLE}
          renderHeaderPrefix={renderHeaderPrefix}
        />
      </div>
    );
  }
);

export interface PierreDiffListProps {
  diff: string;
  diffStyle: DiffViewStyle;
  overflow: DiffOverflowMode;
}

export const PierreDiffList = React.memo(function PierreDiffList({
  diff,
  diffStyle,
  overflow,
}: PierreDiffListProps) {
  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlySet<string>>(
    () => new Set()
  );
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

  const fileDiffs = useMemo<FileDiffMetadata[]>(() => {
    if (!diff.trim()) return [];
    const patches = parsePatchFiles(diff);
    return patches
      .flatMap((patch) => patch.files)
      .filter((file) => Boolean(file.name || file.prevName));
  }, [diff]);

  const baseOptions = useMemo<FileDiffOptions<undefined, undefined>>(
    () => ({
      theme: isDark ? "pierre-dark" : "pierre-light",
      themeType: isDark ? "dark" : "light",
      diffStyle,
      overflow,
      diffIndicators: "bars",
      lineDiffType: "word-alt",
      hunkSeparators: "line-info",
    }),
    [diffStyle, isDark, overflow]
  );

  const handleToggleCollapse = useCallback((fileKey: string) => {
    setCollapsedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(fileKey)) {
        next.delete(fileKey);
      } else {
        next.add(fileKey);
      }
      return next;
    });
  }, []);

  if (fileDiffs.length === 0) {
    if (!diff.trim()) return null;
    return (
      <pre className="overflow-x-auto rounded-lg border border-border bg-secondary/40 p-3 font-mono text-xs leading-relaxed whitespace-pre text-foreground">
        {diff}
      </pre>
    );
  }

  return (
    <div className="flex flex-col gap-2.5">
      {fileDiffs.map((fileDiff, idx) => {
        const fileKey = `${fileDiff.prevName ?? ""}:${fileDiff.name}:${idx}`;
        return (
          <CollapsiblePierreFileDiff
            key={fileKey}
            fileDiff={fileDiff}
            fileKey={fileKey}
            collapsed={collapsedKeys.has(fileKey)}
            baseOptions={baseOptions}
            onToggleCollapse={handleToggleCollapse}
          />
        );
      })}
    </div>
  );
});
