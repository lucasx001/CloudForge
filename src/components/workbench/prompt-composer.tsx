"use client";

import type { ChatStatus } from "ai";
import { useParams } from "next/navigation";
import React, { useCallback, useMemo, useRef, useState } from "react";
import { FileText, GitMerge, RotateCcw, Slash } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import {
  PromptInput,
  PromptInputBody,
  PromptInputButton,
  PromptInputFooter,
  PromptInputSubmit,
  PromptInputTextarea,
  PromptInputTools,
} from "@/components/ai-elements/prompt-input";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { preloadTimelineRow } from "@/components/workbench/conversation-timeline";
import { ModelSelector } from "@/components/workbench/model-selector";
import { SlashCommandMenu } from "@/components/workbench/slash-command-menu";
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
  onSubmit: (rawText?: string) => void;
  onStop: () => void;
}

export const PromptComposer = React.memo(function PromptComposer({
  status,
  running,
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

  const {
    inputText,
    pendingInterrupt,
    storeHasActiveSession,
    isInitializingSandbox,
    isInitError,
    activePrState,
    activePrNumber,
    diffPanelOpen,
  } = useWorkbenchStore(
    useShallow((s) => ({
      inputText: s.inputText,
      pendingInterrupt: s.pendingInterrupt,
      storeHasActiveSession: Boolean(s.threadId),
      isInitializingSandbox:
        s.sessionInitStatus === "initializing" ||
        s.sessionInitStatus === "cloning",
      isInitError: s.sessionInitStatus === "error",
      activePrState: s.activePrState,
      activePrNumber: s.activePrNumber,
      diffPanelOpen: s.diffPanelOpen,
    }))
  );

  const hasActiveSession = storeHasActiveSession || Boolean(routeThreadId);

  const [slashDismissed, setSlashDismissed] = useState(false);
  const [selectedSlashIndex, setSelectedSlashIndex] = useState(0);

  const isPrLocked = activePrState === "merged" || activePrState === "closed";

  const inputDisabled =
    running ||
    Boolean(pendingInterrupt) ||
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

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.nativeEvent.isComposing || !showSlashMenu) return;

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
      }
    },
    [activeSlashIndex, filteredCommands, selectSlashCommand, showSlashMenu]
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

  const handlePromptSubmit = useCallback(
    ({ text }: { text: string }) => {
      if (showSlashMenu) {
        const selected = filteredCommands[activeSlashIndex];
        if (selected) {
          selectSlashCommand(selected);
          return;
        }
      }
      preloadTimelineRow();
      setSlashDismissed(false);
      setSelectedSlashIndex(0);
      onSubmit(text || storeApi.getState().inputText);
    },
    [
      activeSlashIndex,
      filteredCommands,
      onSubmit,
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

  return (
    <div className="relative shrink-0 bg-background px-4 pt-1 pb-4">
      <div
        className={
          diffPanelOpen ? "relative w-full" : "relative mx-auto w-full max-w-4xl"
        }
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
          <PromptInputBody>
            <PromptInputTextarea
              ref={textareaRef}
              rows={2}
              value={inputText}
              disabled={inputDisabled}
              onFocus={preloadTimelineRow}
              onChange={handleTextareaChange}
              onKeyDown={handleKeyDown}
              placeholder={placeholderText}
              className="min-h-15 resize-none px-3.5 py-3 text-[15px] leading-relaxed"
            />
          </PromptInputBody>

          <PromptInputFooter className="px-3 pb-2.5">
            <PromptInputTools className="gap-2">
              <PromptInputButton
                tooltip="唤出内置斜杠命令（/plan）"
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
              <ModelSelector disabled={running} />

              <PromptInputSubmit
                status={status}
                onStop={onStop}
                disabled={!running && (!inputText.trim() || inputDisabled)}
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
