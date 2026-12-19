"use client";

import {
  AlertCircle,
  Check,
  ChevronRight,
  Copy,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  Loader2,
  PanelLeft,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { BundledLanguage } from "shiki";
import { CodeBlock } from "@/components/ai-elements/code-block";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ResizeHandle } from "@/components/workbench/resize-handle";
import { formatByteSize } from "@/lib/attachments/types";
import type { ChangedFileEntry } from "@cloudforge/sandbox/types";
import { cn } from "@/lib/utils";
import type { SandboxMeta } from "@/stores/types";
import { useWorkbenchStoreApi } from "@/stores/workbench-store-provider";

interface FileTreeNode {
  name: string;
  path: string;
  type: "dir" | "file";
  children: FileTreeNode[];
}

interface LoadedFilePayload {
  path: string;
  content: string;
  sizeBytes: number;
  lineCount: number;
  isBinary: boolean;
  truncated: boolean;
}

const EXT_TO_SHIKI_LANG: Record<string, BundledLanguage> = {
  ts: "typescript",
  tsx: "tsx",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "jsx",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "jsonc",
  md: "markdown",
  mdx: "mdx",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  sql: "sql",
  py: "python",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  swift: "swift",
  c: "c",
  h: "c",
  cpp: "cpp",
  hpp: "cpp",
  cs: "csharp",
  php: "php",
  rb: "ruby",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  ps1: "powershell",
  dockerfile: "dockerfile",
  graphql: "graphql",
  gql: "graphql",
  prisma: "prisma",
  vue: "vue",
  svelte: "svelte",
  astro: "astro",
  diff: "diff",
  patch: "diff",
  ini: "ini",
  env: "dotenv",
};

function inferShikiLanguage(filePath: string): BundledLanguage {
  const base = (filePath.split("/").pop() ?? "").toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.")) {
    return "dockerfile";
  }
  if (base === "makefile") return "makefile";
  if (base.startsWith(".env")) return "dotenv";
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx > 0) {
    const ext = base.slice(dotIdx + 1);
    if (ext in EXT_TO_SHIKI_LANG) {
      return EXT_TO_SHIKI_LANG[ext];
    }
  }
  return "text" as BundledLanguage;
}

function buildFileTree(filePaths: string[]): FileTreeNode[] {
  const root: FileTreeNode = {
    name: "",
    path: "",
    type: "dir",
    children: [],
  };

  for (const rawPath of filePaths) {
    const parts = rawPath.split("/").filter(Boolean);
    if (parts.length === 0) continue;

    let current = root;
    let accumPath = "";
    for (let i = 0; i < parts.length; i += 1) {
      const segment = parts[i];
      accumPath = accumPath ? `${accumPath}/${segment}` : segment;
      const isLeaf = i === parts.length - 1;
      const targetType: "dir" | "file" = isLeaf ? "file" : "dir";

      let next = current.children.find(
        (child) => child.name === segment && child.type === targetType
      );
      if (!next) {
        next = {
          name: segment,
          path: accumPath,
          type: targetType,
          children: [],
        };
        current.children.push(next);
      }
      current = next;
    }
  }

  const sortTree = (nodes: FileTreeNode[]): FileTreeNode[] => {
    nodes.sort((a, b) => {
      if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });
    for (const node of nodes) {
      if (node.children.length > 0) {
        sortTree(node.children);
      }
    }
    return nodes;
  };

  return sortTree(root.children);
}

interface TreeBranchProps {
  nodes: FileTreeNode[];
  depth: number;
  expandedDirs: ReadonlySet<string>;
  forceExpandAll: boolean;
  selectedPath: string | null;
  changedStatusMap: ReadonlyMap<string, string>;
  onToggleDir: (dirPath: string) => void;
  onSelectFile: (filePath: string) => void;
}

const TreeBranch = React.memo(function TreeBranch({
  nodes,
  depth,
  expandedDirs,
  forceExpandAll,
  selectedPath,
  changedStatusMap,
  onToggleDir,
  onSelectFile,
}: TreeBranchProps) {
  return (
    <>
      {nodes.map((node) => {
        const paddingLeft = 10 + depth * 14;
        if (node.type === "dir") {
          const isOpen = forceExpandAll || expandedDirs.has(node.path);
          return (
            <div key={`dir:${node.path}`}>
              <button
                type="button"
                onClick={() => onToggleDir(node.path)}
                style={{ paddingLeft }}
                className="flex w-full cursor-pointer items-center gap-1.5 py-1.5 pr-2.5 text-left text-[13px] text-foreground/90 transition-colors hover:bg-muted/70"
              >
                <ChevronRight
                  className={cn(
                    "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
                    isOpen && "rotate-90"
                  )}
                />
                {isOpen ? (
                  <FolderOpen className="size-3.5 shrink-0 text-amber-500/90" />
                ) : (
                  <Folder className="size-3.5 shrink-0 text-amber-500/80" />
                )}
                <span className="truncate font-medium" title={node.path}>
                  {node.name}
                </span>
              </button>
              {isOpen ? (
                <TreeBranch
                  nodes={node.children}
                  depth={depth + 1}
                  expandedDirs={expandedDirs}
                  forceExpandAll={forceExpandAll}
                  selectedPath={selectedPath}
                  changedStatusMap={changedStatusMap}
                  onToggleDir={onToggleDir}
                  onSelectFile={onSelectFile}
                />
              ) : null}
            </div>
          );
        }

        const isSelected = selectedPath === node.path;
        const gitStatus = changedStatusMap.get(node.path);
        const statusDotClass =
          gitStatus && (gitStatus.includes("A") || gitStatus.includes("?"))
            ? "bg-emerald-500"
            : gitStatus && gitStatus.includes("D")
              ? "bg-rose-500"
              : gitStatus
                ? "bg-blue-500"
                : null;

        return (
          <button
            key={`file:${node.path}`}
            type="button"
            onClick={() => onSelectFile(node.path)}
            style={{ paddingLeft: paddingLeft + 18 }}
            className={cn(
              "flex w-full cursor-pointer items-center gap-1.5 py-1.5 pr-2.5 text-left text-[13px] transition-colors",
              isSelected
                ? "bg-accent font-medium text-foreground"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
            )}
          >
            <FileCode2 className="size-3.5 shrink-0 opacity-75" />
            <span className="min-w-0 flex-1 truncate" title={node.path}>
              {node.name}
            </span>
            {statusDotClass ? (
              <span
                title={`Git 状态：${gitStatus}`}
                className={cn("size-1.5 shrink-0 rounded-full", statusDotClass)}
              />
            ) : null}
          </button>
        );
      })}
    </>
  );
});

const DEFAULT_TREE_WIDTH = 220;
const MIN_TREE_WIDTH = 140;
const MIN_CODE_VIEWER_WIDTH = 180;
const TREE_WIDTH_STORAGE_KEY = "cloudforge.repoFileTreeWidth";

function clampTreeWidth(value: number, min: number, max: number): number {
  return Math.min(Math.max(Math.round(value), min), Math.max(min, max));
}

export interface RepoFilesSheetProps {
  threadId: string;
  repoFullName: string | null;
  hasSandbox: boolean;
  isPrLocked?: boolean;
  changedFiles: ChangedFileEntry[];
}

export const RepoFilesSheet = React.memo(function RepoFilesSheet({
  threadId,
  repoFullName,
  hasSandbox,
  isPrLocked = false,
  changedFiles,
}: RepoFilesSheetProps) {
  const storeApi = useWorkbenchStoreApi();
  const [files, setFiles] = useState<string[]>([]);
  const [truncatedList, setTruncatedList] = useState(false);
  const [loadingTree, setLoadingTree] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [treeVisible, setTreeVisible] = useState(true);
  const [expandedDirs, setExpandedDirs] = useState<ReadonlySet<string>>(
    () => new Set()
  );

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [loadedFile, setLoadedFile] = useState<LoadedFilePayload | null>(null);
  const [copiedKey, setCopiedKey] = useState<"path" | "content" | null>(null);

  const splitAreaRef = useRef<HTMLDivElement | null>(null);
  const treeWidthRef = useRef(DEFAULT_TREE_WIDTH);
  const fileCacheRef = useRef<Map<string, LoadedFilePayload>>(new Map());
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastFetchedThreadRef = useRef<string | null>(null);

  const applyTreeWidth = useCallback((rawWidth: number) => {
    const containerWidth = splitAreaRef.current?.clientWidth ?? 560;
    const maxAllowed = Math.max(
      MIN_TREE_WIDTH,
      Math.min(
        containerWidth - MIN_CODE_VIEWER_WIDTH,
        Math.floor(containerWidth * 0.65)
      )
    );
    const clamped = clampTreeWidth(rawWidth, MIN_TREE_WIDTH, maxAllowed);
    treeWidthRef.current = clamped;
    splitAreaRef.current?.style.setProperty("--repo-tree-width", `${clamped}px`);
    return clamped;
  }, []);

  useEffect(() => {
    try {
      const savedWidth = Number.parseInt(
        window.localStorage.getItem(TREE_WIDTH_STORAGE_KEY) ?? "",
        10
      );
      if (Number.isFinite(savedWidth)) {
        applyTreeWidth(savedWidth);
      }
    } catch {
      // 忽略隐私模式 localStorage 异常
    }
  }, [applyTreeWidth]);

  const getTreeWidth = useCallback(() => treeWidthRef.current, []);
  const handleTreeResize = useCallback(
    (nextWidth: number) => {
      applyTreeWidth(nextWidth);
    },
    [applyTreeWidth]
  );
  const handleTreeResizeEnd = useCallback(
    (finalWidth: number) => {
      const clamped = applyTreeWidth(finalWidth);
      try {
        window.localStorage.setItem(TREE_WIDTH_STORAGE_KEY, String(clamped));
      } catch {
        // ignore
      }
    },
    [applyTreeWidth]
  );
  const handleTreeWidthReset = useCallback(() => {
    const clamped = applyTreeWidth(DEFAULT_TREE_WIDTH);
    try {
      window.localStorage.setItem(TREE_WIDTH_STORAGE_KEY, String(clamped));
    } catch {
      // ignore
    }
  }, [applyTreeWidth]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // 会话切换时重置本地缓存与选中状态
  useEffect(() => {
    if (lastFetchedThreadRef.current && lastFetchedThreadRef.current !== threadId) {
      fileCacheRef.current.clear();
      setFiles([]);
      setSelectedPath(null);
      setLoadedFile(null);
      setTreeError(null);
      setFileError(null);
      setSearchQuery("");
      lastFetchedThreadRef.current = null;
    }
  }, [threadId]);

  const syncRestoredSandbox = useCallback(
    (meta?: SandboxMeta | null, recreated?: boolean) => {
      if (!meta?.sandboxId) return;
      const store = storeApi.getState();
      store.patchLocalSession(threadId, {
        sandboxId: meta.sandboxId,
        baseBranch: meta.baseBranch,
        workBranch: meta.workBranch,
      });
      if (store.threadId === threadId) {
        store.setSandboxMeta(meta);
      }
      if (recreated) {
        store.pushToast({
          kind: "info",
          text: `原云端沙箱已休眠，已自动重建（${meta.sandboxId.slice(0, 8)}）并恢复仓库环境`,
        });
      }
    },
    [storeApi, threadId]
  );

  const loadFileContent = useCallback(
    async (filePath: string, opts?: { force?: boolean }) => {
      setSelectedPath(filePath);
      setFileError(null);

      if (!opts?.force) {
        const cached = fileCacheRef.current.get(filePath);
        if (cached) {
          setLoadedFile(cached);
          setLoadingFile(false);
          return;
        }
      }

      setLoadingFile(true);
      try {
        const res = await fetch(
          `/api/agent/sessions/${encodeURIComponent(threadId)}/files?path=${encodeURIComponent(filePath)}`,
          { cache: "no-store" }
        );
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          path?: string;
          content?: string;
          sizeBytes?: number;
          lineCount?: number;
          isBinary?: boolean;
          truncated?: boolean;
          recreated?: boolean;
          sandboxMeta?: SandboxMeta;
        };

        if (!res.ok || !data.ok) {
          throw new Error(data.error || `读取文件失败 (HTTP ${res.status})`);
        }

        if (data.sandboxMeta) {
          syncRestoredSandbox(data.sandboxMeta, data.recreated);
        }

        const payload: LoadedFilePayload = {
          path: data.path ?? filePath,
          content: data.content ?? "",
          sizeBytes: data.sizeBytes ?? 0,
          lineCount: data.lineCount ?? 0,
          isBinary: Boolean(data.isBinary),
          truncated: Boolean(data.truncated),
        };
        fileCacheRef.current.set(filePath, payload);
        setLoadedFile(payload);
      } catch (err) {
        setLoadedFile(null);
        setFileError(
          err instanceof Error ? err.message : "读取文件内容失败，请稍后重试"
        );
      } finally {
        setLoadingFile(false);
      }
    },
    [syncRestoredSandbox, threadId]
  );

  const loadFileTree = useCallback(
    async (opts?: { force?: boolean }) => {
      if (!threadId) return;
      if (opts?.force) {
        fileCacheRef.current.clear();
      }
      setLoadingTree(true);
      setTreeError(null);
      try {
        const res = await fetch(
          `/api/agent/sessions/${encodeURIComponent(threadId)}/files`,
          { cache: "no-store" }
        );
        const data = (await res.json().catch(() => ({}))) as {
          ok?: boolean;
          error?: string;
          files?: string[];
          truncated?: boolean;
          recreated?: boolean;
          sandboxMeta?: SandboxMeta;
        };

        if (!res.ok || !data.ok) {
          throw new Error(data.error || `加载仓库文件树失败 (HTTP ${res.status})`);
        }

        if (data.sandboxMeta) {
          syncRestoredSandbox(data.sandboxMeta, data.recreated);
        }

        const nextFiles = Array.isArray(data.files) ? data.files : [];
        lastFetchedThreadRef.current = threadId;
        setFiles(nextFiles);
        setTruncatedList(Boolean(data.truncated));

        // 默认展开顶层关键目录（如 src），方便一眼浏览项目结构
        const defaultDirs = new Set<string>();
        for (const p of nextFiles) {
          const firstSeg = p.split("/")[0];
          if (firstSeg && p.includes("/")) {
            defaultDirs.add(firstSeg);
            if (defaultDirs.size >= 4) break;
          }
        }
        setExpandedDirs(defaultDirs);

        // 若尚未选择文件，优先选中 README.md 或 package.json 或第一个文件
        setSelectedPath((prevSelected) => {
          if (prevSelected && nextFiles.includes(prevSelected)) {
            if (opts?.force) {
              void loadFileContent(prevSelected, { force: true });
            }
            return prevSelected;
          }
          const preferred =
            nextFiles.find((f) => /^readme\.md$/i.test(f)) ??
            nextFiles.find((f) => f === "package.json") ??
            nextFiles[0] ??
            null;
          if (preferred) {
            void loadFileContent(preferred, { force: opts?.force });
          } else {
            setLoadedFile(null);
          }
          return preferred;
        });
      } catch (err) {
        setTreeError(
          err instanceof Error ? err.message : "加载仓库文件树失败"
        );
      } finally {
        setLoadingTree(false);
      }
    },
    [loadFileContent, syncRestoredSandbox, threadId]
  );

  // 挂载或切回仓库文件标签时按需加载文件树
  useEffect(() => {
    if (!hasSandbox || !threadId) return;
    if (lastFetchedThreadRef.current !== threadId || files.length === 0) {
      void loadFileTree();
    }
  }, [files.length, hasSandbox, loadFileTree, threadId]);

  const changedStatusMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of changedFiles) {
      const normalized = entry.path.trim().replace(/^\.\//, "");
      if (normalized) {
        map.set(normalized, entry.status);
      }
    }
    return map;
  }, [changedFiles]);

  const trimmedSearch = searchQuery.trim().toLowerCase();
  const filteredFiles = useMemo(() => {
    if (!trimmedSearch) return files;
    return files.filter((p) => p.toLowerCase().includes(trimmedSearch));
  }, [files, trimmedSearch]);

  const treeNodes = useMemo(
    () => buildFileTree(filteredFiles),
    [filteredFiles]
  );

  const handleToggleDir = useCallback((dirPath: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) {
        next.delete(dirPath);
      } else {
        next.add(dirPath);
      }
      return next;
    });
  }, []);

  const handleSelectFile = useCallback(
    (filePath: string) => {
      void loadFileContent(filePath);
    },
    [loadFileContent]
  );

  const handleCopy = useCallback(async (kind: "path" | "content", text: string) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(kind);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedKey(null);
      }, 1800);
    } catch {
      // ignore clipboard errors
    }
  }, []);

  if (!hasSandbox) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2.5 p-8 text-center">
        <Folder className="size-7 text-muted-foreground/50" />
        <p className="text-sm font-medium text-foreground">
          {isPrLocked ? "云端沙箱已销毁" : "云端沙箱尚未就绪"}
        </p>
        <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
          {isPrLocked
            ? "该会话关联的 PR 已结束，无法浏览沙箱中的仓库文件。"
            : "请等待沙箱初始化完成，或发送消息激活沙箱后再浏览仓库文件。"}
        </p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 二级工具条：目录开关 + 仓库名与文件计数 + 刷新目录 */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            type="button"
            variant={treeVisible ? "secondary" : "ghost"}
            size="xs"
            onClick={() => setTreeVisible((v) => !v)}
            title={treeVisible ? "隐藏文件树" : "显示文件树"}
            className="h-7 gap-1 px-2 text-xs shadow-none"
          >
            <PanelLeft className="size-3.5" />
            <span>目录</span>
          </Button>
          <span
            className="truncate font-mono text-xs font-medium text-foreground"
            title={repoFullName || "仓库文件"}
          >
            {repoFullName || "仓库文件"}
          </span>
          {files.length > 0 ? (
            <Badge
              variant="outline"
              className="shrink-0 rounded-md border-border bg-secondary/60 px-1.5 py-0 font-mono text-[11px] font-normal text-muted-foreground"
            >
              {files.length}
              {truncatedList ? "+" : ""}
            </Badge>
          ) : null}
        </div>

        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={loadingTree}
          onClick={() => void loadFileTree({ force: true })}
          className="h-7 gap-1.5 border-border bg-transparent px-2 text-xs text-muted-foreground shadow-none hover:bg-accent hover:text-foreground"
        >
          <RefreshCw className={cn("size-3.5", loadingTree && "animate-spin")} />
          刷新
        </Button>
      </div>

      <div
        ref={splitAreaRef}
        className="flex min-h-0 flex-1 flex-col sm:flex-row"
      >
        {/* 左侧：仓库文件树（支持左右拖拽调节宽度） */}
        {treeVisible ? (
          <>
            <aside className="flex max-h-56 shrink-0 flex-col border-b border-border/70 bg-sidebar/40 sm:max-h-none sm:w-[var(--repo-tree-width,220px)] sm:border-r sm:border-b-0">
            <div className="shrink-0 border-b border-border/70 p-2">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="筛选文件..."
                  className="h-7.5 bg-background pr-7 pl-8 text-xs shadow-none"
                />
                {searchQuery ? (
                  <button
                    type="button"
                    onClick={() => setSearchQuery("")}
                    aria-label="清空搜索"
                    className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                ) : null}
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto py-1">
              {loadingTree && files.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 px-4 py-10 text-center text-xs text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" />
                  <span>正在加载仓库文件树...</span>
                  <span className="text-[11px] opacity-75">
                    若沙箱已超时休眠，将自动重建并恢复环境
                  </span>
                </div>
              ) : treeError ? (
                <div className="space-y-2 p-3 text-xs text-rose-600 dark:text-rose-400">
                  <div className="flex items-start gap-1.5">
                    <AlertCircle className="mt-0.5 size-4 shrink-0" />
                    <span className="leading-relaxed">{treeError}</span>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => void loadFileTree({ force: true })}
                    className="h-7 text-xs"
                  >
                    重试加载
                  </Button>
                </div>
              ) : treeNodes.length === 0 ? (
                <div className="px-3 py-8 text-center text-xs text-muted-foreground">
                  {trimmedSearch ? "未找到匹配的文件" : "仓库中暂无文件"}
                </div>
              ) : (
                <TreeBranch
                  nodes={treeNodes}
                  depth={0}
                  expandedDirs={expandedDirs}
                  forceExpandAll={Boolean(trimmedSearch)}
                  selectedPath={selectedPath}
                  changedStatusMap={changedStatusMap}
                  onToggleDir={handleToggleDir}
                  onSelectFile={handleSelectFile}
                />
              )}
            </div>
          </aside>
          <ResizeHandle
            direction="right"
            label="拖拽调整文件树宽度"
            getCurrentWidth={getTreeWidth}
            onResize={handleTreeResize}
            onResizeEnd={handleTreeResizeEnd}
            onReset={handleTreeWidthReset}
            className="-mx-0.5 sm:flex"
          />
          </>
        ) : null}

        {/* 右侧：选中文件内容查看器 */}
        <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
          {selectedPath ? (
            <>
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/30 px-3 py-1.5">
                <div className="flex min-w-0 items-center gap-1.5">
                  <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                  <span
                    className="truncate font-mono text-xs font-medium text-foreground"
                    title={selectedPath}
                  >
                    {selectedPath}
                  </span>
                  {loadedFile ? (
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                      {loadedFile.isBinary
                        ? formatByteSize(loadedFile.sizeBytes)
                        : `${loadedFile.lineCount} 行 · ${formatByteSize(loadedFile.sizeBytes)}`}
                    </span>
                  ) : null}
                  {loadedFile?.truncated ? (
                    <Badge
                      variant="outline"
                      className="rounded px-1.5 py-0 text-[10px] text-amber-600 dark:text-amber-400"
                    >
                      前 512 KB
                    </Badge>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => void handleCopy("path", selectedPath)}
                    title="复制文件路径"
                    className="h-6.5 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                  >
                    {copiedKey === "path" ? (
                      <Check className="size-3 text-emerald-500" />
                    ) : (
                      <Copy className="size-3" />
                    )}
                    路径
                  </Button>
                  {loadedFile && !loadedFile.isBinary && loadedFile.content ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        void handleCopy("content", loadedFile.content)
                      }
                      title="复制文件内容"
                      className="h-6.5 gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                    >
                      {copiedKey === "content" ? (
                        <Check className="size-3 text-emerald-500" />
                      ) : (
                        <Copy className="size-3" />
                      )}
                      复制
                    </Button>
                  ) : null}
                </div>
              </div>

              <div className="min-h-0 flex-1 overflow-auto p-2.5">
                {loadingFile ? (
                  <div className="flex items-center justify-center gap-2 py-16 text-xs text-muted-foreground">
                    <Loader2 className="size-4 animate-spin" />
                    <span>正在读取文件内容...</span>
                  </div>
                ) : fileError ? (
                  <div className="flex items-start gap-2 rounded-lg border border-rose-500/35 bg-rose-500/10 p-4 text-xs text-rose-600 dark:text-rose-400">
                    <AlertCircle className="mt-0.5 size-4 shrink-0" />
                    <span>{fileError}</span>
                  </div>
                ) : loadedFile?.isBinary ? (
                  <div className="flex flex-col items-center justify-center gap-2 py-20 text-center text-xs text-muted-foreground">
                    <FileCode2 className="size-6 opacity-50" />
                    <span>
                      该文件为二进制文件（{formatByteSize(loadedFile.sizeBytes)}
                      ），暂不支持文本预览。
                    </span>
                  </div>
                ) : loadedFile ? (
                  <CodeBlock
                    code={loadedFile.content}
                    language={inferShikiLanguage(loadedFile.path)}
                    showLineNumbers
                    className="rounded-lg border-border/80 text-xs"
                  />
                ) : null}
              </div>
            </>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center text-xs text-muted-foreground">
              <Folder className="size-6 opacity-45" />
              <span>在左侧文件树中选择任意文件即可预览代码内容</span>
            </div>
          )}
        </main>
      </div>
    </div>
  );
});
