"use client";

import { useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  Ban,
  Bot,
  Check,
  ChevronDown,
  Clock,
  FolderTree,
  Loader2,
  Wrench,
} from "lucide-react";
import React, { useCallback, useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { TimelineRow } from "@/components/TimelineRow";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  formatSubagentDuration,
  getSubagentRoleMeta,
} from "@/components/workbench/subagent-card";
import { UsageMetricsInline } from "@/components/workbench/usage-metrics-badge";
import {
  type CloudForgeUIMessage,
  type SubagentCardData,
  type SubagentDetailResponse,
  summarizeToolArgs,
} from "@/lib/chat/types";
import { cn } from "@/lib/utils";
import type { SubagentLiveTraceState } from "@/stores/types";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

const EMPTY_SUBAGENT_MAP: Record<string, SubagentCardData> = {};
const EMPTY_LIVE_TRACES_MAP: Record<string, SubagentLiveTraceState> = {};

function buildLiveTraceMessage(
  subagentId: string,
  model: string,
  trace: SubagentLiveTraceState | undefined,
  isStreaming: boolean
): CloudForgeUIMessage | null {
  if (!trace || trace.parts.length === 0) return null;

  const uiParts: CloudForgeUIMessage["parts"] = [];
  for (let i = 0; i < trace.parts.length; i += 1) {
    const p = trace.parts[i];
    if (p.kind === "reasoning") {
      uiParts.push({
        type: "reasoning",
        text: p.text,
        state: isStreaming && i === trace.parts.length - 1 ? "streaming" : "done",
      });
    } else if (p.kind === "text") {
      uiParts.push({
        type: "text",
        text: p.text,
        state: isStreaming && i === trace.parts.length - 1 ? "streaming" : "done",
      });
    } else if (p.kind === "tool") {
      const argSummary = summarizeToolArgs(p.name, p.args);
      const title = [
        p.step > 0 ? `#${p.step} ${p.name}` : p.name,
        argSummary ? `· ${argSummary}` : "",
      ]
        .filter(Boolean)
        .join(" ");

      if (p.status === "error") {
        uiParts.push({
          type: "dynamic-tool",
          toolName: p.name,
          toolCallId: p.callId,
          title,
          state: "output-error",
          input: p.args,
          errorText: p.output || "工具执行失败",
        });
      } else if (p.status === "completed") {
        uiParts.push({
          type: "dynamic-tool",
          toolName: p.name,
          toolCallId: p.callId,
          title,
          state: "output-available",
          input: p.args,
          output: {
            text: p.output ?? "",
            durationMs: p.durationMs ?? 0,
            step: p.step,
          },
        });
      } else {
        uiParts.push({
          type: "dynamic-tool",
          toolName: p.name,
          toolCallId: p.callId,
          title,
          state: "input-available",
          input: p.args,
        });
      }
    }
  }

  return {
    id: `subagent-live-${subagentId}`,
    role: "assistant",
    metadata: { model },
    parts: uiParts,
  };
}

async function fetchSubagentDetail(
  threadId: string,
  subagentId: string
): Promise<SubagentDetailResponse> {
  const res = await fetch(
    `/api/agent/sessions/${encodeURIComponent(threadId)}/subagents/${encodeURIComponent(subagentId)}`,
    { cache: "no-store" }
  );
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as {
      error?: string;
    } | null;
    throw new Error(body?.error || "读取子代理完整轨迹失败");
  }
  return (await res.json()) as SubagentDetailResponse;
}

export interface SubagentDetailSheetProps {
  threadId: string;
}

export const SubagentDetailSheet = React.memo(function SubagentDetailSheet({
  threadId,
}: SubagentDetailSheetProps) {
  const storeApi = useWorkbenchStoreApi();
  const { inspectedSubagentId, subagentsMap, liveTracesMap } =
    useWorkbenchStore(
      useShallow((s) => ({
        inspectedSubagentId: s.inspectedSubagentIdByThread[threadId] ?? null,
        subagentsMap: s.subagentsByThread[threadId] ?? EMPTY_SUBAGENT_MAP,
        liveTracesMap:
          s.liveSubagentTracesByThread[threadId] ?? EMPTY_LIVE_TRACES_MAP,
      }))
    );

  const subagentList = useMemo(
    () => Object.values(subagentsMap),
    [subagentsMap]
  );

  const activeSubagentId =
    inspectedSubagentId && subagentsMap[inspectedSubagentId]
      ? inspectedSubagentId
      : (inspectedSubagentId ?? subagentList[subagentList.length - 1]?.subagentId ?? null);

  const activeCard = activeSubagentId
    ? (subagentsMap[activeSubagentId] ?? null)
    : null;
  const activeLiveTrace = activeSubagentId
    ? liveTracesMap[activeSubagentId]
    : undefined;

  const isLiveRunning =
    activeCard?.status === "running" || activeCard?.status === "queued";
  const shouldFetchPersisted = Boolean(
    threadId && activeSubagentId && !isLiveRunning
  );

  const {
    data: persistedDetail,
    isLoading: loadingDetail,
    error: detailError,
  } = useQuery({
    queryKey: ["subagent-detail", threadId, activeSubagentId],
    queryFn: () => fetchSubagentDetail(threadId, activeSubagentId!),
    enabled: shouldFetchPersisted,
    staleTime: 60_000,
  });

  const handleSelectSubagent = useCallback(
    (nextId: string) => {
      storeApi
        .getState()
        .openSubagentInspector(nextId, subagentsMap[nextId], threadId);
    },
    [storeApi, subagentsMap, threadId]
  );

  const displayMeta = activeCard ?? persistedDetail?.meta ?? null;

  const liveMessage = useMemo(
    () =>
      activeSubagentId && displayMeta
        ? buildLiveTraceMessage(
            activeSubagentId,
            displayMeta.model,
            activeLiveTrace,
            isLiveRunning
          )
        : null,
    [activeSubagentId, displayMeta, activeLiveTrace, isLiveRunning]
  );

  if (!activeSubagentId || !displayMeta) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground">
        <Bot className="size-8 opacity-40" />
        <div>点击对话时间线中的任意子任务卡片即可在此查看完整执行轨迹</div>
      </div>
    );
  }

  const roleMeta = getSubagentRoleMeta(displayMeta.role);
  const RoleIcon = roleMeta.icon;
  const persistedMessages = persistedDetail?.messages ?? [];
  const showPersisted = !isLiveRunning && persistedMessages.length > 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 顶部子任务选择器与元信息 */}
      <div className="flex shrink-0 flex-col gap-2.5 border-b border-border/60 bg-background/60 px-4 py-3">
        {subagentList.length > 1 ? (
          <Select
            value={activeSubagentId}
            onValueChange={handleSelectSubagent}
          >
            <SelectTrigger className="h-8 w-full bg-background text-xs">
              <SelectValue placeholder="选择子任务" />
            </SelectTrigger>
            <SelectContent>
              {subagentList.map((item) => (
                <SelectItem
                  key={item.subagentId}
                  value={item.subagentId}
                  className="text-xs"
                >
                  <span className="font-mono uppercase">[{item.role}]</span>{" "}
                  {item.title}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}

        <div className="flex items-start gap-2">
          <div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border border-border bg-secondary/50">
            <RoleIcon className="size-4 text-foreground" />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <div className="text-sm font-semibold text-foreground">
              {displayMeta.title}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge
                variant="outline"
                className={cn(
                  "h-5 rounded px-1.5 font-mono text-[10px] font-medium",
                  roleMeta.badgeClass
                )}
              >
                {roleMeta.label}
              </Badge>
              <Badge
                variant="outline"
                className="h-5 rounded border-border bg-secondary/40 px-1.5 font-mono text-[10px] font-normal text-muted-foreground"
              >
                {displayMeta.model}
              </Badge>
              <Badge
                variant="outline"
                className="h-5 gap-1 rounded border-border bg-background px-1.5 text-[10px] font-normal text-foreground"
              >
                {displayMeta.status === "running" ? (
                  <>
                    <Loader2 className="size-2.5 animate-spin text-cyan-500" />
                    运行中
                  </>
                ) : displayMeta.status === "queued" ? (
                  <>
                    <Clock className="size-2.5 text-muted-foreground" />
                    排队中
                  </>
                ) : displayMeta.status === "completed" ? (
                  <>
                    <Check className="size-2.5 text-emerald-500" />
                    已完成
                  </>
                ) : displayMeta.status === "aborted" ? (
                  <>
                    <Ban className="size-2.5 text-amber-500" />
                    已中止
                  </>
                ) : (
                  <>
                    <AlertCircle className="size-2.5 text-rose-500" />
                    失败
                  </>
                )}
              </Badge>
              <span className="inline-flex items-center gap-1 font-mono text-[11px] text-muted-foreground">
                <Wrench className="size-3" />
                {displayMeta.toolCallCount} 次工具
              </span>
              {displayMeta.durationMs > 0 ? (
                <span className="font-mono text-[11px] text-muted-foreground">
                  {formatSubagentDuration(displayMeta.durationMs)}
                </span>
              ) : null}
              {displayMeta.usage ? (
                <UsageMetricsInline
                  usage={displayMeta.usage}
                  compact
                  className="text-[11px]"
                />
              ) : null}
            </div>
          </div>
        </div>

        {/* 主 Agent 下发的任务说明书（默认折叠） */}
        {displayMeta.prompt ||
        (displayMeta.scopePaths && displayMeta.scopePaths.length > 0) ? (
          <Collapsible
            defaultOpen={false}
            className="rounded-md border border-border/70 bg-secondary/25 text-xs"
          >
            <CollapsibleTrigger className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-left text-muted-foreground hover:text-foreground [&[data-state=open]>svg]:rotate-180">
              <span className="font-medium">查看主 Agent 下发的任务说明书</span>
              <ChevronDown className="size-3.5 transition-transform" />
            </CollapsibleTrigger>
            <CollapsibleContent className="space-y-2 border-t border-border/60 px-3 py-2">
              {displayMeta.scopePaths && displayMeta.scopePaths.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <FolderTree className="size-3.5 shrink-0 text-muted-foreground" />
                  {displayMeta.scopePaths.map((p) => (
                    <Badge
                      key={p}
                      variant="outline"
                      className="rounded border-border bg-background px-1.5 py-0 font-mono text-[10px] font-normal text-foreground"
                    >
                      {p}
                    </Badge>
                  ))}
                </div>
              ) : null}
              {displayMeta.prompt ? (
                <div className="leading-relaxed whitespace-pre-wrap text-foreground/90">
                  {displayMeta.prompt}
                </div>
              ) : null}
            </CollapsibleContent>
          </Collapsible>
        ) : null}
      </div>

      {/* 子代理执行轨迹流 */}
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
        {displayMeta.errorText ? (
          <Alert className="border-rose-500/40 bg-rose-500/10 py-2.5">
            <AlertCircle className="size-4 text-rose-500" />
            <AlertTitle className="text-xs font-semibold">
              {displayMeta.status === "aborted" ? "子任务已中止" : "子任务执行异常"}
            </AlertTitle>
            <AlertDescription className="text-xs whitespace-pre-wrap">
              {displayMeta.errorText}
            </AlertDescription>
          </Alert>
        ) : null}

        {isLiveRunning ? (
          liveMessage ? (
            <TimelineRow message={liveMessage} isStreamingMessage />
          ) : (
            <div className="rounded-lg border border-border bg-card px-4 py-3 text-xs text-muted-foreground">
              <Shimmer duration={1.3}>
                {displayMeta.currentAction || "正在初始化子代理上下文并开始执行..."}
              </Shimmer>
            </div>
          )
        ) : showPersisted ? (
          persistedMessages.map((msg) => (
            <TimelineRow
              key={msg.id}
              message={msg}
              isStreamingMessage={false}
            />
          ))
        ) : loadingDetail ? (
          liveMessage ? (
            <TimelineRow message={liveMessage} isStreamingMessage={false} />
          ) : (
            <div className="flex flex-col gap-2.5 py-2">
              <div className="h-12 w-full animate-pulse rounded-lg bg-secondary/50" />
              <div className="h-24 w-full animate-pulse rounded-lg bg-secondary/40" />
            </div>
          )
        ) : detailError ? (
          liveMessage ? (
            <TimelineRow message={liveMessage} isStreamingMessage={false} />
          ) : (
            <div className="rounded-lg border border-border bg-secondary/30 p-3 text-xs text-muted-foreground">
              未能读取持久化轨迹（
              {detailError instanceof Error ? detailError.message : "未知错误"}
              ）。
              {displayMeta.summary ? (
                <div className="mt-2 border-t border-border pt-2 whitespace-pre-wrap text-foreground">
                  {displayMeta.summary}
                </div>
              ) : null}
            </div>
          )
        ) : liveMessage ? (
          <TimelineRow message={liveMessage} isStreamingMessage={false} />
        ) : displayMeta.summary ? (
          <div className="rounded-lg border border-border bg-card p-3.5 text-xs leading-relaxed whitespace-pre-wrap text-foreground">
            {displayMeta.summary}
          </div>
        ) : (
          <div className="py-6 text-center text-xs text-muted-foreground">
            暂无可展示的详细工具轨迹。
          </div>
        )}
      </div>
    </div>
  );
});
