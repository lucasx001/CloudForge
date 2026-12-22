"use client";

import React from "react";
import {
  Check,
  ChevronDown,
  Circle,
  CircleDot,
  Copy,
  ExternalLink,
  FileCode2,
  FileSpreadsheet,
  FileText,
  GitPullRequest,
  HelpCircle,
  ImageIcon,
  Info,
  Loader2,
  Paperclip,
} from "lucide-react";
import {
  Message,
  MessageAction,
  MessageActions,
  MessageContent,
  MessageResponse,
  MessageToolbar,
} from "@/components/ai-elements/message";
import {
  Plan,
  PlanAction,
  PlanContent,
  PlanHeader,
  PlanTitle,
  PlanTrigger,
} from "@/components/ai-elements/plan";
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from "@/components/ai-elements/reasoning";
import { Shimmer } from "@/components/ai-elements/shimmer";
import {
  Tool,
  ToolContent,
  ToolHeader,
  ToolInput,
  ToolOutput,
} from "@/components/ai-elements/tool";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { CompactionCard } from "@/components/workbench/compaction-card";
import { PlanDocCard } from "@/components/workbench/plan-doc-card";
import {
  SubagentCard,
  SubagentGroupCard,
} from "@/components/workbench/subagent-card";
import { UsageMetricsInline } from "@/components/workbench/usage-metrics-badge";
import {
  type AttachmentCategory,
  type SerializedMessageAttachment,
  buildAttachmentPreviewUrl,
  formatByteSize,
} from "@/lib/attachments/types";
import {
  type CloudForgeUIMessage,
  DEFAULT_MODEL_LABEL,
  type SandboxToolOutputPayload,
  type SubagentCardData,
  summarizeToolArgs,
} from "@/lib/chat/types";
import { cn } from "@/lib/utils";
import { useWorkbenchStore } from "@/stores/workbench-store-provider";

function isSandboxToolOutput(
  value: unknown
): value is SandboxToolOutputPayload {
  return (
    typeof value === "object" &&
    value !== null &&
    "text" in value &&
    typeof (value as SandboxToolOutputPayload).text === "string"
  );
}

function TimelineAttachmentIcon({
  category,
}: {
  category: AttachmentCategory;
}) {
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

const UserMessageAttachments = React.memo(function UserMessageAttachments({
  attachments,
}: {
  attachments: SerializedMessageAttachment[];
}) {
  if (attachments.length === 0) return null;

  return (
    <div className="flex max-w-full flex-wrap justify-end gap-2">
      {attachments.map((att) => {
        const previewHref = buildAttachmentPreviewUrl(att.id);
        const subMeta = att.metaLabel
          ? `${att.metaLabel} · ${formatByteSize(att.byteSize)}`
          : formatByteSize(att.byteSize);

        if (att.category === "image") {
          return (
            <a
              key={att.id}
              href={previewHref}
              target="_blank"
              rel="noopener noreferrer"
              className="group/att relative flex max-w-56 flex-col overflow-hidden rounded-lg border border-border bg-card transition-colors hover:border-foreground/30"
              title={`点击查看原图：${att.filename}`}
            >
              <div className="relative h-28 w-44 overflow-hidden bg-muted/60">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={previewHref}
                  alt={att.filename}
                  loading="lazy"
                  className="size-full object-cover transition-transform duration-200 group-hover/att:scale-[1.03]"
                />
              </div>
              <div className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs">
                <Paperclip className="size-3 shrink-0 text-muted-foreground" />
                <span className="truncate font-medium text-foreground">
                  {att.filename}
                </span>
              </div>
            </a>
          );
        }

        return (
          <a
            key={att.id}
            href={previewHref}
            target="_blank"
            rel="noopener noreferrer"
            className="flex max-w-64 items-center gap-2.5 rounded-lg border border-border bg-card px-3 py-2 text-xs transition-colors hover:border-foreground/30 hover:bg-secondary/40"
            title={`点击查看附件：${att.filename}`}
          >
            <div className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border/70 bg-muted/50">
              <TimelineAttachmentIcon category={att.category} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium text-foreground">
                {att.filename}
              </div>
              <div className="truncate text-[11px] text-muted-foreground">
                {subMeta}
              </div>
            </div>
            <ExternalLink className="size-3.5 shrink-0 text-muted-foreground" />
          </a>
        );
      })}
    </div>
  );
});

interface TimelineRowProps {
  message: CloudForgeUIMessage;
  isStreamingMessage: boolean;
  sessionCacheHitRate?: number;
  sessionCachedInputTokens?: number;
  sessionCacheMissInputTokens?: number;
}

export const TimelineRow = React.memo(function TimelineRow({
  message,
  isStreamingMessage,
  sessionCacheHitRate,
  sessionCachedInputTokens,
  sessionCacheMissInputTokens,
}: TimelineRowProps) {
  const copyKey = `msg-${message.id}`;
  const copiedKey = useWorkbenchStore((s) => s.copiedKey);
  const markCopied = useWorkbenchStore((s) => s.markCopied);
  const openPlanDocPreview = useWorkbenchStore((s) => s.openPlanDocPreview);
  const openSubagentInspector = useWorkbenchStore(
    (s) => s.openSubagentInspector
  );
  const activeThreadId = useWorkbenchStore((s) => s.threadId);
  const effectiveThreadId = message.metadata?.threadId ?? activeThreadId;
  const inspectedSubagentId = useWorkbenchStore((s) =>
    effectiveThreadId
      ? (s.inspectedSubagentIdByThread[effectiveThreadId] ?? null)
      : null
  );
  const copied = copiedKey === copyKey;

  if (message.role === "user") {
    const text = message.parts
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("");

    if (message.metadata?.isResumeAction) {
      return (
        <div className="flex items-center gap-2 rounded-md border border-border bg-secondary/40 px-3 py-2 text-[13px] text-muted-foreground">
          <Info className="size-4 shrink-0 text-foreground" />
          <span>{text}</span>
        </div>
      );
    }

    const slashCommand = message.metadata?.slashCommand;
    const attachments = message.metadata?.attachments ?? [];

    return (
      <Message from="user" className="max-w-[88%] items-end gap-1.5">
        {slashCommand ? (
          <Badge
            variant="outline"
            className={cn(
              "rounded-md px-2 py-0.5 font-mono text-xs font-medium",
              slashCommand === "subagent"
                ? "border-cyan-500/40 bg-cyan-500/12 text-cyan-700 dark:text-cyan-300"
                : slashCommand === "compact"
                  ? "border-violet-500/40 bg-violet-500/12 text-violet-700 dark:text-violet-300"
                  : "border-border bg-secondary/60 text-foreground"
            )}
          >
            /{slashCommand}
          </Badge>
        ) : null}
        {attachments.length > 0 ? (
          <UserMessageAttachments attachments={attachments} />
        ) : null}
        {text ? (
          <MessageContent className="rounded-lg text-[15px] leading-relaxed whitespace-pre-wrap break-words selection:bg-sky-500/50 selection:text-white dark:selection:bg-sky-500/35 dark:selection:text-primary-foreground group-[.is-user]:bg-primary group-[.is-user]:px-4 group-[.is-user]:py-2.5 group-[.is-user]:text-primary-foreground">
            {text}
          </MessageContent>
        ) : null}
      </Message>
    );
  }

  const modelLabel = message.metadata?.model ?? DEFAULT_MODEL_LABEL;
  const usage = message.metadata?.usage;

  const fullCopyableText = message.parts
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("\n\n")
    .trim();

  const hasRenderablePart = message.parts.some(
    (p) =>
      p.type === "text" ||
      p.type === "reasoning" ||
      p.type === "dynamic-tool" ||
      p.type === "data-status" ||
      p.type === "data-compaction" ||
      p.type === "data-plan" ||
      p.type === "data-plan-doc" ||
      p.type === "data-clarification" ||
      p.type === "data-subagent" ||
      p.type === "data-pr"
  );

  // 将连续的同批次 `data-subagent` 聚合为并行分组，避免刷屏
  type RenderEntry =
    | { kind: "part"; part: CloudForgeUIMessage["parts"][number]; index: number }
    | { kind: "subagent-group"; cards: SubagentCardData[]; index: number };

  const renderEntries: RenderEntry[] = [];
  for (let i = 0; i < message.parts.length; i += 1) {
    const part = message.parts[i];
    if (part.type === "data-subagent") {
      const prev = renderEntries[renderEntries.length - 1];
      if (
        prev &&
        prev.kind === "subagent-group" &&
        prev.cards[0]?.batchId &&
        prev.cards[0].batchId === part.data.batchId
      ) {
        prev.cards.push(part.data);
      } else {
        renderEntries.push({
          kind: "subagent-group",
          cards: [part.data],
          index: i,
        });
      }
      continue;
    }
    renderEntries.push({ kind: "part", part, index: i });
  }

  async function handleCopyText(textToCopy: string, key: string) {
    if (!textToCopy) return;
    try {
      await navigator.clipboard.writeText(textToCopy);
      markCopied(key);
    } catch {
      // 忽略剪贴板权限异常
    }
  }

  return (
    <Message from="assistant" className="max-w-full">
      <MessageContent className="w-full gap-2.5">
        {!hasRenderablePart && isStreamingMessage ? (
          <div className="w-full rounded-lg border border-border bg-card px-4 py-3 text-sm text-muted-foreground">
            <Shimmer duration={1.2}>正在思考回复...</Shimmer>
          </div>
        ) : null}

        {renderEntries.map((entry) => {
          if (entry.kind === "subagent-group") {
            const handleInspect = (card: SubagentCardData) => {
              openSubagentInspector(
                card.subagentId,
                card,
                effectiveThreadId ?? undefined
              );
            };
            if (entry.cards.length === 1) {
              const single = entry.cards[0];
              return (
                <SubagentCard
                  key={`subagent-${single.subagentId}-${entry.index}`}
                  card={single}
                  isInspected={inspectedSubagentId === single.subagentId}
                  onInspect={handleInspect}
                />
              );
            }
            return (
              <SubagentGroupCard
                key={`subagent-group-${entry.cards[0]?.batchId || entry.index}`}
                cards={entry.cards}
                inspectedSubagentId={inspectedSubagentId}
                onInspect={handleInspect}
              />
            );
          }

          const { part, index: partIndex } = entry;
          if (part.type === "reasoning") {
            if (!part.text) return null;
            const partStreaming =
              isStreamingMessage && part.state === "streaming";
            return (
              <Reasoning
                key={`reasoning-${partIndex}`}
                isStreaming={partStreaming}
                defaultOpen={partStreaming}
                className="mb-0 rounded-lg border border-border bg-secondary/40 px-3.5 py-2.5"
              >
                <ReasoningTrigger
                  className="cursor-pointer text-[13px] text-muted-foreground hover:text-foreground"
                  getThinkingMessage={(streaming, duration) => {
                    if (streaming) {
                      return (
                        <Shimmer duration={1.2}>
                          {`正在思考 (${modelLabel})...`}
                        </Shimmer>
                      );
                    }
                    if (duration !== undefined && duration > 0) {
                      return (
                        <span>
                          思考过程 ({modelLabel} · {duration}s)
                        </span>
                      );
                    }
                    return <span>思考过程 ({modelLabel})</span>;
                  }}
                />
                <ReasoningContent className="mt-2 border-t border-border pt-2 text-[13px] leading-relaxed text-muted-foreground">
                  {part.text}
                </ReasoningContent>
              </Reasoning>
            );
          }

          if (part.type === "text") {
            if (!part.text) return null;
            const partStreaming =
              isStreamingMessage && part.state === "streaming";
            return (
              <div
                key={`text-${partIndex}`}
                className="w-full overflow-x-auto rounded-lg border border-border bg-card px-4 py-3.5 text-[15px] leading-relaxed text-foreground"
              >
                <MessageResponse isAnimating={partStreaming}>
                  {part.text}
                </MessageResponse>
              </div>
            );
          }

          if (part.type === "dynamic-tool") {
            const isRunning =
              part.state === "input-available" ||
              part.state === "input-streaming";
            const isError = part.state === "output-error";
            const isCompleted = part.state === "output-available";
            const inputRecord =
              part.input && typeof part.input === "object"
                ? (part.input as Record<string, unknown>)
                : {};
            const argSummary = summarizeToolArgs(part.toolName, inputRecord);
            const structuredOut = isSandboxToolOutput(part.output)
              ? part.output
              : null;

            const baseTitle =
              part.title ??
              [part.toolName, argSummary ? `· ${argSummary}` : ""]
                .filter(Boolean)
                .join(" ");
            const durationMs =
              structuredOut && structuredOut.durationMs > 0
                ? structuredOut.durationMs
                : undefined;

            const renderedOutput = structuredOut ? (
              <pre className="max-h-65 overflow-y-auto bg-secondary/40 p-3 font-mono text-[13px] leading-relaxed whitespace-pre-wrap break-words text-foreground">
                {structuredOut.text}
              </pre>
            ) : typeof part.output === "string" && part.output ? (
              <pre className="max-h-65 overflow-y-auto bg-secondary/40 p-3 font-mono text-[13px] leading-relaxed whitespace-pre-wrap break-words text-foreground">
                {part.output}
              </pre>
            ) : isRunning ? (
              <div className="p-3 text-[13px] text-muted-foreground">
                <Shimmer duration={1.5}>正在云端沙箱执行...</Shimmer>
              </div>
            ) : undefined;

            return (
              <Tool
                key={`tool-${part.toolCallId}-${partIndex}`}
                defaultOpen={false}
                className={cn(
                  "mb-0 rounded-lg bg-card",
                  isError
                    ? "border-red-500/40"
                    : isRunning
                      ? "border-blue-500/40"
                      : isCompleted
                        ? "border-emerald-500/35"
                        : "border-border"
                )}
              >
                <ToolHeader
                  type="dynamic-tool"
                  toolName={part.toolName}
                  title={baseTitle}
                  durationMs={durationMs}
                  state={part.state}
                  className="cursor-pointer py-2.5"
                />
                <ToolContent className="space-y-3 border-t border-border p-3">
                  {Object.keys(inputRecord).length > 0 ? (
                    <ToolInput input={inputRecord} />
                  ) : null}
                  <ToolOutput
                    output={isError ? undefined : renderedOutput}
                    errorText={
                      isError ? (part.errorText ?? "工具执行失败") : undefined
                    }
                  />
                </ToolContent>
              </Tool>
            );
          }

          if (part.type === "data-status") {
            return (
              <div
                key={`status-${part.id ?? partIndex}`}
                className="flex items-center gap-2 rounded-md border border-border bg-secondary/40 px-3.5 py-2 text-[13px] text-muted-foreground"
              >
                <Info className="size-4 shrink-0 text-foreground" />
                <span>{part.data.message}</span>
              </div>
            );
          }

          if (part.type === "data-compaction") {
            return (
              <CompactionCard
                key={`compaction-${part.id ?? partIndex}`}
                data={part.data}
              />
            );
          }

          if (part.type === "data-plan") {
            const plan = part.data;
            const steps = Array.isArray(plan.steps) ? plan.steps : [];
            const completedCount = steps.filter(
              (s) => s.status === "completed"
            ).length;
            const hasInProgress = steps.some((s) => s.status === "in_progress");
            const allCompleted =
              steps.length > 0 && completedCount === steps.length;

            return (
              <Plan
                key={`plan-${part.id ?? partIndex}`}
                defaultOpen
                isStreaming={isStreamingMessage && hasInProgress}
                className="w-full gap-3 rounded-lg border-border bg-card py-3.5 shadow-none"
              >
                <PlanHeader className="px-4 py-0">
                  <div className="min-w-0">
                    <PlanTitle className="text-sm font-semibold text-foreground">
                      {plan.title || "执行计划"}
                    </PlanTitle>
                  </div>
                  <PlanAction className="flex items-center gap-1.5">
                    <Badge
                      variant="outline"
                      className={cn(
                        "rounded-md px-2 py-0.5 font-mono text-xs font-normal",
                        allCompleted
                          ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                          : "border-border bg-secondary/50 text-foreground"
                      )}
                    >
                      {completedCount}/{steps.length}
                    </Badge>
                    <PlanTrigger />
                  </PlanAction>
                </PlanHeader>

                <PlanContent className="flex flex-col gap-1.5 px-4 py-0">
                  {steps.map((step, idx) => {
                    const isActiveStep =
                      step.status === "in_progress" && isStreamingMessage;
                    return (
                      <div
                        key={`${part.id ?? partIndex}-step-${idx}`}
                        className={cn(
                          "flex items-center gap-2 rounded-md border px-3 py-2 text-[13px]",
                          isActiveStep
                            ? "border-foreground/40 bg-secondary/50 text-foreground"
                            : step.status === "in_progress"
                              ? "border-border bg-secondary/30 text-foreground"
                              : step.status === "completed"
                                ? "border-border bg-secondary/20 text-muted-foreground line-through"
                                : "border-border/70 bg-transparent text-muted-foreground"
                        )}
                      >
                        {step.status === "completed" ? (
                          <Check className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                        ) : isActiveStep ? (
                          <Loader2 className="size-4 shrink-0 animate-spin text-foreground" />
                        ) : step.status === "in_progress" ? (
                          <CircleDot className="size-4 shrink-0 text-muted-foreground" />
                        ) : (
                          <Circle className="size-4 shrink-0 text-muted-foreground/50" />
                        )}
                        <span className="min-w-0 flex-1">{step.title}</span>
                      </div>
                    );
                  })}
                </PlanContent>
              </Plan>
            );
          }

          if (part.type === "data-plan-doc") {
            const docCopyKey = `doc-${part.id ?? `${message.id}-${partIndex}`}`;
            return (
              <PlanDocCard
                key={`plan-doc-${part.id ?? partIndex}`}
                doc={part.data}
                copied={copiedKey === docCopyKey}
                onCopy={() => void handleCopyText(part.data.content, docCopyKey)}
                onPreview={(doc) => openPlanDocPreview(doc)}
              />
            );
          }

          if (part.type === "data-clarification") {
            const clarification = part.data;
            return (
              <Collapsible
                key={`clarification-${part.id ?? partIndex}`}
                defaultOpen={false}
                className="w-full rounded-lg border border-border bg-secondary/30 text-[13px]"
              >
                <CollapsibleTrigger className="flex w-full cursor-pointer items-center justify-between gap-2 px-3.5 py-2.5 text-left select-none [&[data-state=open]>span:last-child>svg]:rotate-180">
                  <span className="flex min-w-0 items-center gap-2 font-medium text-foreground">
                    <HelpCircle className="size-4 shrink-0 text-orange-600 dark:text-orange-400" />
                    <span className="truncate">
                      {clarification.title || "澄清提问"}
                    </span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    <Badge
                      variant="outline"
                      className="rounded-md border-border bg-background px-2 py-0.5 font-mono text-xs font-normal text-muted-foreground"
                    >
                      {clarification.questions.length} 个问题
                    </Badge>
                    <ChevronDown className="size-4 text-muted-foreground transition-transform" />
                  </span>
                </CollapsibleTrigger>
                <CollapsibleContent className="space-y-2.5 border-t border-border px-3.5 py-3">
                  {clarification.context ? (
                    <p className="text-muted-foreground">
                      {clarification.context}
                    </p>
                  ) : null}
                  <div className="space-y-2">
                    {clarification.questions.map((q, qIdx) => (
                      <div key={q.id} className="space-y-1.5">
                        <div className="font-medium text-foreground">
                          {qIdx + 1}. {q.question}
                        </div>
                        <div className="flex flex-wrap gap-1.5 pl-3">
                          {q.options.map((opt) => (
                            <span
                              key={opt.key}
                              className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-0.5 text-xs text-muted-foreground"
                            >
                              <span className="font-mono font-medium text-foreground">
                                {opt.key}.
                              </span>
                              <span>{opt.label}</span>
                            </span>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                  {clarification.responseSummary ? (
                    <div className="mt-1 border-t border-border pt-2 whitespace-pre-wrap text-xs text-muted-foreground">
                      {clarification.responseSummary}
                    </div>
                  ) : null}
                </CollapsibleContent>
              </Collapsible>
            );
          }

          if (part.type === "data-pr") {
            return (
              <Alert
                key={`pr-${part.id ?? partIndex}`}
                className="rounded-lg border-emerald-500/35 bg-emerald-500/[0.06] px-4 py-3"
              >
                <GitPullRequest className="size-4 text-emerald-600 dark:text-emerald-400" />
                <AlertTitle className="text-sm font-semibold text-foreground">
                  Pull Request #{part.data.prNumber}{" "}
                  {part.data.updated ? "已更新" : "已创建"}
                </AlertTitle>
                <AlertDescription className="mt-1 gap-1 text-[13px] text-muted-foreground">
                  <div className="font-mono">分支：{part.data.workBranch}</div>
                  <a
                    href={part.data.prUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 break-all text-foreground underline underline-offset-4 hover:opacity-80"
                  >
                    {part.data.prUrl}
                    <ExternalLink className="size-3.5 shrink-0" />
                  </a>
                </AlertDescription>
              </Alert>
            );
          }

          return null;
        })}

        {usage || (!isStreamingMessage && fullCopyableText) ? (
          <MessageToolbar className="mt-1">
            {usage ? (
              <UsageMetricsInline
                usage={usage}
                modelLabel={modelLabel}
                isLive={isStreamingMessage}
                sessionCacheHitRate={sessionCacheHitRate}
                sessionCachedInputTokens={sessionCachedInputTokens}
                sessionCacheMissInputTokens={sessionCacheMissInputTokens}
              />
            ) : (
              <div className="font-mono text-xs text-muted-foreground">
                {modelLabel}
              </div>
            )}
            {!isStreamingMessage && fullCopyableText ? (
              <MessageActions>
                <MessageAction
                  tooltip={copied ? "已复制" : "复制回复"}
                  label="复制回复"
                  onClick={() => void handleCopyText(fullCopyableText, copyKey)}
                  className="size-7 text-muted-foreground hover:text-foreground"
                >
                  {copied ? (
                    <Check className="size-3.5 text-foreground" />
                  ) : (
                    <Copy className="size-3.5" />
                  )}
                </MessageAction>
              </MessageActions>
            ) : null}
          </MessageToolbar>
        ) : null}
      </MessageContent>
    </Message>
  );
});
