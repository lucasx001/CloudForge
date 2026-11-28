"use client";

import React, { useMemo, useState } from "react";
import type { ChangedFileEntry } from "@/lib/sandbox/types";

interface ParsedFileDiff {
  filePath: string;
  lines: string[];
  additions: number;
  deletions: number;
}

function splitDiffByFile(diffText: string): ParsedFileDiff[] {
  if (!diffText.trim()) return [];
  const rawSections = diffText.split(/(?=^diff --git )/m).filter((s) => s.trim());

  return rawSections.map((section) => {
    const lines = section.replace(/\r\n/g, "\n").split("\n");
    const headerMatch = /^diff --git a\/(.+?) b\/(.+)$/.exec(lines[0] ?? "");
    const filePath = headerMatch?.[2] ?? "changes.patch";

    let additions = 0;
    let deletions = 0;
    for (const line of lines) {
      if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
      else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
    }

    return {
      filePath,
      lines,
      additions,
      deletions,
    };
  });
}

interface DiffViewerProps {
  changedFiles: ChangedFileEntry[];
  diff: string;
}

export const DiffViewer = React.memo(function DiffViewer({
  changedFiles,
  diff,
}: DiffViewerProps) {
  const [copied, setCopied] = useState(false);
  const fileDiffs = useMemo(() => splitDiffByFile(diff), [diff]);

  async function handleCopyPatch() {
    if (!diff) return;
    try {
      await navigator.clipboard.writeText(diff);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // 忽略剪贴板异常
    }
  }

  if (changedFiles.length === 0 && !diff.trim()) {
    return (
      <div
        style={{
          padding: 20,
          textAlign: "center",
          fontSize: 13,
          color: "var(--muted)",
          border: "1px dashed var(--border)",
          borderRadius: 10,
        }}
      >
        暂无代码变更。任务启动后，云端沙箱中的修改会实时汇总到这里。
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text)" }}>
          变更文件（{changedFiles.length || fileDiffs.length}）
        </div>
        {diff ? (
          <button
            type="button"
            className="md-code-copy"
            onClick={() => void handleCopyPatch()}
          >
            {copied ? "✓ 已复制 Patch" : "复制完整 Diff"}
          </button>
        ) : null}
      </div>

      {changedFiles.length > 0 ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {changedFiles.map((file) => {
            const isAdded = file.status.includes("?") || file.status.includes("A");
            const isDeleted = file.status.includes("D");
            const badgeColor = isAdded
              ? "#34d399"
              : isDeleted
                ? "#f87171"
                : "#fbbf24";
            return (
              <span
                key={`${file.status}-${file.path}`}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  fontSize: 12,
                  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                  background: "var(--panel-subtle)",
                  border: "1px solid var(--border)",
                  borderRadius: 6,
                  padding: "3px 8px",
                  color: "#e2e8f0",
                }}
              >
                <span style={{ color: badgeColor, fontWeight: 700 }}>
                  {file.status}
                </span>
                <span>{file.path}</span>
              </span>
            );
          })}
        </div>
      ) : null}

      {fileDiffs.length > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {fileDiffs.map((file) => (
            <details
              key={file.filePath}
              open
              style={{
                border: "1px solid var(--border)",
                borderRadius: 10,
                background: "#0d1117",
                overflow: "hidden",
              }}
            >
              <summary
                style={{
                  cursor: "pointer",
                  padding: "8px 12px",
                  background: "var(--panel-subtle)",
                  borderBottom: "1px solid var(--border)",
                  fontSize: 12,
                  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  userSelect: "none",
                }}
              >
                <span style={{ color: "#f8fafc", fontWeight: 600 }}>
                  {file.filePath}
                </span>
                <span style={{ display: "flex", gap: 8 }}>
                  <span style={{ color: "#34d399" }}>+{file.additions}</span>
                  <span style={{ color: "#f87171" }}>-{file.deletions}</span>
                </span>
              </summary>

              <div className="diff-code-scroll">
                {file.lines.map((line, idx) => {
                  let lineClass = "diff-line";
                  if (line.startsWith("+++") || line.startsWith("---")) {
                    lineClass = "diff-line diff-line-meta";
                  } else if (line.startsWith("+")) {
                    lineClass = "diff-line diff-line-add";
                  } else if (line.startsWith("-")) {
                    lineClass = "diff-line diff-line-del";
                  } else if (line.startsWith("@@")) {
                    lineClass = "diff-line diff-line-hunk";
                  } else if (line.startsWith("diff --git")) {
                    lineClass = "diff-line diff-line-meta";
                  }

                  return (
                    <div key={idx} className={lineClass}>
                      {line || " "}
                    </div>
                  );
                })}
              </div>
            </details>
          ))}
        </div>
      ) : null}
    </div>
  );
});
