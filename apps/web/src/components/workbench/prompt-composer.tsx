"use client";

import type { ChatStatus } from "ai";
import {
  AlertCircle,
  AlertTriangle,
  Bot,
  FileCode2,
  FileSpreadsheet,
  FileText,
  GitMerge,
  ImageIcon,
  Loader2,
  Minimize2,
  Paperclip,
  RotateCcw,
  Slash,
  X,
} from "lucide-react";
import { useParams } from "next/navigation";
import React, { useCallback, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  PromptInput,
  PromptInputBody,
  PromptInputButton,
  PromptInputFooter,
  PromptInputHeader,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
} from "@/components/ai-elements/prompt-input";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { preloadTimelineRow } from "@/components/workbench/conversation-timeline";
import { ContextUsageIndicator } from "@/components/workbench/context-usage-indicator";
import { ModelSelector } from "@/components/workbench/model-selector";
import { SlashCommandMenu } from "@/components/workbench/slash-command-menu";
import {
  type ComposerAttachmentItem,
  useAttachmentUpload,
} from "@/hooks/use-attachment-upload";
import {
  ATTACHMENT_INPUT_ACCEPT,
  type AttachmentCategory,
  type SerializedMessageAttachment,
  formatByteSize,
} from "@/lib/attachments/types";
import { cn } from "@/lib/utils";
import {
  type SlashCommandOption,
  detectActiveSlashCommand,
  filterSlashCommands,
  getComposerPlaceholder,
  matchSlashQuery,
} from "@/lib/workbench/commands";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

export interface PromptComposerProps {
  status: ChatStatus;
  running: boolean;
  diffPanelOpen?: boolean;
  onSubmit: (
    rawText?: string,
    attachments?: SerializedMessageAttachment[]
  ) => Promise<boolean> | void;
  onStop: () => void;
}

function AttachmentCategoryIcon({ category }: { category: AttachmentCategory }) {
  if (category === "image") {
    return <ImageIcon className="size-4 shrink-0 text-sky-500" />;
  }
  if (category === "spreadsheet") {
    return <FileSpreadsheet className="size-4 shrink-0 text-emerald-500" />;
  }
  if (category === "document") {
    return <FileText className="size-4 shrink-0 text-amber-500" />;
  }
  return <FileCode2 className="size-4 shrink-0 text-violet-500" />;
}

interface ComposerAttachmentCardProps {
  item: ComposerAttachmentItem;
  disabled?: boolean;
  onRemove: (localId: string) => void;
}

const ComposerAttachmentCard = React.memo(function ComposerAttachmentCard({
  item,
  disabled = false,
  onRemove,
}: ComposerAttachmentCardProps) {
  const isBusy = item.status === "uploading" || item.status === "parsing";
  const isError = item.status === "error";
  const previewSrc = item.localPreviewUrl || item.summary?.previewUrl;

  const subLabel = isError
    ? item.errorMessage || "上传失败"
    : item.status === "uploading"
      ? `上传中 ${item.progress}%`
      : item.status === "parsing"
        ? "正在解析内容..."
        : item.summary?.metaLabel
          ? `${item.summary.metaLabel} · ${formatByteSize(item.summary.byteSize)}`
          : formatByteSize(item.byteSize);

  return (
    <div
      className={cn(
        "group relative flex max-w-64 min-w-0 items-center gap-2.5 rounded-lg border px-2.5 py-1.5 text-xs transition-colors",
        isError
          ? "border-rose-500/45 bg-rose-500/10 text-rose-700 dark:text-rose-300"
          : "border-border bg-background/80 text-foreground"
      )}
    >
      {item.category === "image" && previewSrc ? (
        <div className="relative size-9 shrink-0 overflow-hidden rounded-md border border-border bg-muted">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={previewSrc}
            alt={item.filename}
            className="size-full object-cover"
          />
          {isBusy ? (
            <div className="absolute inset-0 flex items-center justify-center bg-background/65">
              <Loader2 className="size-3.5 animate-spin text-foreground" />
            </div>
          ) : null}
        </div>
      ) : (
        <div className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border/70 bg-muted/60">
          {isBusy ? (
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          ) : isError ? (
            <AlertCircle className="size-4 text-rose-500" />
          ) : (
            <AttachmentCategoryIcon category={item.category} />
          )}
        </div>
      )}

      <div className="min-w-0 flex-1 pr-4">
        <div className="flex items-center gap-1">
          <span className="truncate font-medium" title={item.filename}>
            {item.filename}
          </span>
          {item.summary?.warning ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex shrink-0 cursor-help text-amber-500">
                  <AlertTriangle className="size-3.5" />
                </span>
              </TooltipTrigger>
              <TooltipContent side="top" className="max-w-xs text-xs">
                {item.summary.warning}
              </TooltipContent>
            </Tooltip>
          ) : null}
        </div>
        <div
          className={cn(
            "truncate text-[11px]",
            isError ? "text-rose-600 dark:text-rose-300" : "text-muted-foreground"
          )}
          title={subLabel}
        >
          {subLabel}
        </div>
      </div>

      <button
        type="button"
        disabled={disabled}
        onClick={() => onRemove(item.localId)}
        aria-label={`移除附件 ${item.filename}`}
        className="absolute top-1 right-1 inline-flex size-5 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
      >
        <X className="size-3" />
      </button>
    </div>
  );
});

export const PromptComposer = React.memo(function PromptComposer({
  status,
  running,
  diffPanelOpen = false,
  onSubmit,
  onStop,
}: PromptComposerProps) {
  const storeApi = useWorkbenchStoreApi();
  const params = useParams<{ threadId?: string }>();
  const routeThreadId =
    typeof params?.threadId === "string" && params.threadId
      ? decodeURIComponent(params.threadId)
      : null;
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const filePickerRef = useRef<HTMLInputElement | null>(null);

  const {
    inputText,
    pendingInterrupt,
    storeThreadId,
    isInitializingSandbox,
    isInitError,
    activePrState,
    activePrNumber,
  } = useWorkbenchStore(
    useShallow((s) => ({
      inputText: s.inputText,
      pendingInterrupt: s.pendingInterrupt,
      storeThreadId: s.threadId,
      isInitializingSandbox:
        s.sessionInitStatus === "initializing" ||
        s.sessionInitStatus === "cloning",
      isInitError: s.sessionInitStatus === "error",
      activePrState: s.activePrState,
      activePrNumber: s.activePrNumber,
    }))
  );

  const activeThreadId = routeThreadId ?? storeThreadId;
  const hasActiveSession = Boolean(activeThreadId);

  const {
    items: attachmentItems,
    readyAttachments,
    hasUploadingOrParsing,
    hasFailedItems,
    quotaError,
    dismissQuotaError,
    addFiles,
    removeAttachment,
    clearSentAttachments,
  } = useAttachmentUpload(activeThreadId);

  const [slashDismissed, setSlashDismissed] = useState(false);
  const [selectedSlashIndex, setSelectedSlashIndex] = useState(0);
  const [isDragOver, setIsDragOver] = useState(false);

  const isPrLocked = activePrState === "merged" || activePrState === "closed";
  const isBlockingInterrupt =
    pendingInterrupt?.kind === "clarification" ||
    pendingInterrupt?.kind === "plan_review";

  const inputDisabled =
    running ||
    isBlockingInterrupt ||
    !hasActiveSession ||
    isInitializingSandbox ||
    isInitError ||
    isPrLocked;

  const slashQuery =
    slashDismissed || inputDisabled ? null : matchSlashQuery(inputText);

  const filteredCommands = useMemo(
    () => filterSlashCommands(slashQuery),
    [slashQuery]
  );

  const activeSlashCommand = useMemo(
    () => detectActiveSlashCommand(inputText),
    [inputText]
  );

  const showSlashMenu = filteredCommands.length > 0;
  const activeSlashIndex = showSlashMenu
    ? Math.min(selectedSlashIndex, filteredCommands.length - 1)
    : 0;

  const selectSlashCommand = useCallback(
    (option: SlashCommandOption) => {
      storeApi.getState().setInputText(`${option.command} `);
      setSlashDismissed(false);
      setSelectedSlashIndex(0);
      textareaRef.current?.focus();
    },
    [storeApi]
  );

  const handleTextareaChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      storeApi.getState().setInputText(e.target.value);
      setSlashDismissed(false);
      setSelectedSlashIndex(0);
    },
    [storeApi]
  );

  const handleOpenAttachmentPicker = useCallback(() => {
    if (inputDisabled) return;
    filePickerRef.current?.click();
  }, [inputDisabled]);

  const handleFileInputChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      if (e.currentTarget.files && e.currentTarget.files.length > 0) {
        addFiles(e.currentTarget.files);
      }
      e.currentTarget.value = "";
    },
    [addFiles]
  );

  const handleTextareaPaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      if (inputDisabled) return;
      const clipItems = e.clipboardData?.items;
      if (!clipItems) return;

      const pastedFiles: File[] = [];
      for (const item of clipItems) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) pastedFiles.push(f);
        }
      }

      if (pastedFiles.length > 0) {
        e.preventDefault();
        addFiles(pastedFiles);
      }
    },
    [addFiles, inputDisabled]
  );

  const handleDragOver = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (inputDisabled) return;
      if (e.dataTransfer?.types?.includes("Files")) {
        e.preventDefault();
        e.stopPropagation();
        setIsDragOver(true);
      }
    },
    [inputDisabled]
  );

  const handleDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) {
      return;
    }
    setIsDragOver(false);
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      setIsDragOver(false);
      if (inputDisabled) return;
      if (e.dataTransfer?.types?.includes("Files")) {
        e.preventDefault();
        e.stopPropagation();
      }
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        addFiles(e.dataTransfer.files);
      }
    },
    [addFiles, inputDisabled]
  );

  const handleRemoveAttachment = useCallback(
    (localId: string) => {
      void removeAttachment(localId);
    },
    [removeAttachment]
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.nativeEvent.isComposing) return;

      if (showSlashMenu) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSelectedSlashIndex((prev) => (prev + 1) % filteredCommands.length);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSelectedSlashIndex(
            (prev) =>
              (prev - 1 + filteredCommands.length) % filteredCommands.length
          );
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          const selected = filteredCommands[activeSlashIndex];
          if (selected) selectSlashCommand(selected);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setSlashDismissed(true);
          return;
        }
      }

      if (
        e.key === "Backspace" &&
        e.currentTarget.value === "" &&
        attachmentItems.length > 0
      ) {
        e.preventDefault();
        const last = attachmentItems[attachmentItems.length - 1];
        if (last) {
          void removeAttachment(last.localId);
        }
      }
    },
    [
      activeSlashIndex,
      attachmentItems,
      filteredCommands,
      removeAttachment,
      selectSlashCommand,
      showSlashMenu,
    ]
  );

  const handleTriggerSlash = useCallback(() => {
    const store = storeApi.getState();
    setSlashDismissed(false);
    setSelectedSlashIndex(0);
    if (!store.inputText.startsWith("/")) {
      store.setInputText("/");
    }
    textareaRef.current?.focus();
  }, [storeApi]);

  const handleRequestCompact = useCallback(() => {
    if (inputDisabled) return;
    const store = storeApi.getState();
    const current = store.inputText.trim();
    if (!current.toLowerCase().startsWith("/compact")) {
      store.setInputText(current ? `/compact ${current}` : "/compact ");
    }
    setSlashDismissed(true);
    setSelectedSlashIndex(0);
    textareaRef.current?.focus();
  }, [inputDisabled, storeApi]);

  const handlePromptSubmit = useCallback(
    async ({ text }: { text: string }) => {
      if (showSlashMenu) {
        const selected = filteredCommands[activeSlashIndex];
        if (selected) {
          selectSlashCommand(selected);
          return;
        }
      }
      if (hasUploadingOrParsing) {
        storeApi.getState().pushToast({
          kind: "info",
          text: "附件正在上传并解析中，请稍候完成后再发送。",
        });
        return;
      }
      if (hasFailedItems) {
        storeApi.getState().pushToast({
          kind: "error",
          text: "存在上传失败的附件，请先点击右上角 × 移除失败项后再发送。",
        });
        return;
      }

      preloadTimelineRow();
      setSlashDismissed(false);
      setSelectedSlashIndex(0);

      const submitted = await onSubmit(
        text || storeApi.getState().inputText,
        readyAttachments
      );
      if (submitted !== false) {
        clearSentAttachments();
      }
    },
    [
      activeSlashIndex,
      clearSentAttachments,
      filteredCommands,
      hasFailedItems,
      hasUploadingOrParsing,
      onSubmit,
      readyAttachments,
      selectSlashCommand,
      showSlashMenu,
      storeApi,
    ]
  );

  const placeholderText = getComposerPlaceholder(pendingInterrupt, {
    hasActiveSession,
    isInitializingSandbox,
    prState: activePrState,
    prNumber: activePrNumber,
  });

  const handleOpenReopenDialog = useCallback(() => {
    storeApi.getState().setClosedPrDialogOpen(true);
  }, [storeApi]);

  const canSubmitTurn =
    !inputDisabled &&
    !hasUploadingOrParsing &&
    !hasFailedItems &&
    (Boolean(inputText.trim()) || readyAttachments.length > 0);

  return (
    <div className="relative shrink-0 bg-background px-4 pt-1 pb-4">
      <input
        ref={filePickerRef}
        type="file"
        multiple
        accept={ATTACHMENT_INPUT_ACCEPT}
        onChange={handleFileInputChange}
        className="hidden"
        aria-label="选择本地附件上传"
      />

      <div
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={cn(
          diffPanelOpen ? "relative w-full" : "relative mx-auto w-full max-w-4xl",
          isDragOver &&
            "rounded-xl ring-2 ring-sky-500/60 ring-offset-2 ring-offset-background"
        )}
      >
        {showSlashMenu ? (
          <SlashCommandMenu
            commands={filteredCommands}
            selectedIndex={activeSlashIndex}
            onSelect={selectSlashCommand}
            onHoverIndex={setSelectedSlashIndex}
            className="right-0 left-0"
          />
        ) : null}

        <PromptInput
          onSubmit={handlePromptSubmit}
          className="[&_[data-slot=input-group]]:border-border [&_[data-slot=input-group]]:bg-muted/35 [&_[data-slot=input-group]]:shadow-[0_2px_16px_-4px_rgba(0,0,0,0.06)] dark:[&_[data-slot=input-group]]:bg-card/95 dark:[&_[data-slot=input-group]]:shadow-[0_4px_24px_-4px_rgba(0,0,0,0.45)]"
        >
          {attachmentItems.length > 0 || quotaError ? (
            <PromptInputHeader className="w-full flex-col items-stretch gap-2 border-b border-border/60 px-3 pt-2.5 pb-2">
              {quotaError ? (
                <div
                  role="alert"
                  className="flex items-start justify-between gap-2 rounded-md border border-rose-500/45 bg-rose-500/12 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
                >
                  <div className="flex items-start gap-2">
                    <AlertCircle className="mt-0.5 size-4 shrink-0 text-rose-500" />
                    <span className="leading-relaxed">{quotaError}</span>
                  </div>
                  <button
                    type="button"
                    onClick={dismissQuotaError}
                    aria-label="关闭存储上限警告"
                    className="shrink-0 rounded p-0.5 opacity-75 transition-opacity hover:opacity-100"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              ) : null}

              {attachmentItems.length > 0 ? (
                <div className="flex flex-wrap items-center gap-2">
                  {attachmentItems.map((item) => (
                    <ComposerAttachmentCard
                      key={item.localId}
                      item={item}
                      disabled={running}
                      onRemove={handleRemoveAttachment}
                    />
                  ))}
                </div>
              ) : null}
            </PromptInputHeader>
          ) : null}

          <PromptInputBody>
            <PromptInputTextarea
              ref={textareaRef}
              rows={2}
              value={inputText}
              disabled={inputDisabled}
              onFocus={preloadTimelineRow}
              onChange={handleTextareaChange}
              onKeyDown={handleKeyDown}
              onPaste={handleTextareaPaste}
              placeholder={placeholderText}
              className="min-h-15 resize-none px-3.5 py-3 text-[15px] leading-relaxed"
            />
          </PromptInputBody>

          <PromptInputFooter className="px-3 pb-2.5">
            <PromptInputTools className="gap-2">
              <PromptInputButton
                tooltip="上传本地附件（图片、代码/文本/日志/CSV、PDF、Word、Excel，支持拖拽与粘贴）"
                disabled={inputDisabled}
                onClick={handleOpenAttachmentPicker}
                aria-label="上传本地附件"
                className="size-8 border border-border bg-transparent p-0 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Paperclip className="size-4" />
              </PromptInputButton>

              <PromptInputButton
                tooltip="唤出内置斜杠命令（/plan、/subagent、/compact）"
                disabled={inputDisabled}
                onClick={handleTriggerSlash}
                className="h-8 gap-1 border border-border bg-transparent px-2.5 text-[13px] text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Slash className="size-3.5" />
                <span>命令</span>
              </PromptInputButton>

              {activeSlashCommand === "plan" ? (
                <Badge
                  variant="outline"
                  className="h-8 gap-1.5 rounded-md border-foreground/30 bg-secondary/60 px-2.5 font-mono text-xs font-normal text-foreground"
                >
                  <FileText className="size-3.5" />
                  <span>Plan 模式 · 输出 implement.md 供审阅</span>
                </Badge>
              ) : activeSlashCommand === "subagent" ? (
                <Badge
                  variant="outline"
                  className="h-8 gap-1.5 rounded-md border-cyan-500/40 bg-cyan-500/12 px-2.5 font-mono text-xs font-normal text-cyan-700 dark:text-cyan-300"
                >
                  <Bot className="size-3.5" />
                  <span>Subagent 委派 · 拆解任务并派发子代理执行</span>
                </Badge>
              ) : activeSlashCommand === "compact" ? (
                <Badge
                  variant="outline"
                  className="h-8 gap-1.5 rounded-md border-violet-500/40 bg-violet-500/12 px-2.5 font-mono text-xs font-normal text-violet-700 dark:text-violet-300"
                >
                  <Minimize2 className="size-3.5" />
                  <span>Compact · 压缩历史上下文（可直接回车或补充重点）</span>
                </Badge>
              ) : null}

              {activePrState === "merged" ? (
                <Badge
                  variant="outline"
                  className="h-8 gap-1.5 rounded-full border-purple-500/30 bg-purple-500/12 px-3 text-xs font-medium text-purple-700 dark:text-purple-300"
                >
                  <GitMerge className="size-3.5" />
                  <span>
                    {activePrNumber
                      ? `PR #${activePrNumber} 已合并 · 会话已锁定`
                      : "PR 已合并 · 会话已锁定"}
                  </span>
                </Badge>
              ) : activePrState === "closed" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={handleOpenReopenDialog}
                  className="h-8 gap-1.5 border-rose-500/35 bg-rose-500/10 px-3 text-xs font-medium text-rose-700 shadow-none hover:bg-rose-500/15 dark:text-rose-300"
                >
                  <RotateCcw className="size-3.5" />
                  <span>
                    {activePrNumber
                      ? `Reopen PR #${activePrNumber} 并恢复沙箱`
                      : "Reopen PR 并恢复沙箱"}
                  </span>
                </Button>
              ) : null}
            </PromptInputTools>

            <div className="flex shrink-0 items-center gap-1.5">
              <ContextUsageIndicator
                threadId={activeThreadId}
                disabled={inputDisabled}
                onRequestCompact={handleRequestCompact}
              />

              <ModelSelector disabled={running} />

              <PromptInputSubmit
                status={status}
                onStop={onStop}
                disabled={!running && !canSubmitTurn}
                variant={running ? "outline" : "default"}
                className="h-9 px-3.5 shadow-none"
              />
            </div>
          </PromptInputFooter>
        </PromptInput>
      </div>
    </div>
  );
});
