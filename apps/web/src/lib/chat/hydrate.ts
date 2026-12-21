import { stripRepoContextReminders } from "@cloudforge/repo-context";
import {
  AIMessage,
  type BaseMessage,
  HumanMessage,
  ToolMessage,
} from "@langchain/core/messages";
import type { SerializedMessageAttachment } from "@/lib/attachments/types";
import {
  type CloudForgeUIMessage,
  type CompactionCardData,
  DEFAULT_MODEL_LABEL,
  type PlanCardData,
  type SubagentCardData,
  summarizeToolArgs,
} from "@/lib/chat/types";
import {
  AskUserQuestionArgsSchema,
  DelegateSubagentArgsSchema,
  SubmitPlanArgsSchema,
  type SubagentRole,
  SubagentRoleSchema,
  UpdatePlanArgsSchema,
} from "@/lib/code-agent/tools";
import type { AgentSubagentRow } from "@cloudforge/db/schema";
import {
  computeCacheHitRate,
  computeOutputTokensPerSec,
  createUsageAccumulator,
  extractMessageText,
  extractStandardMessageTiming,
  extractStandardMessageUsage,
  type UsageAccumulator,
} from "@cloudforge/llm/message-utils";
import { cleanTextAcrossProviders } from "@cloudforge/llm/registry";
import type { SlashCommand } from "@/lib/unified-agent/graph";
import type { SubagentStatus } from "@/lib/unified-agent/subagent-graph";

function parseLeadingSlashPrefix(text: string): {
  slashCommand?: SlashCommand;
  displayText: string;
} {
  if (text.startsWith("/plan ")) {
    return { slashCommand: "plan", displayText: text.slice(6).trim() };
  }
  if (text.startsWith("/subagent ")) {
    return { slashCommand: "subagent", displayText: text.slice(10).trim() };
  }
  if (text === "/compact") {
    return { slashCommand: "compact", displayText: "" };
  }
  if (text.startsWith("/compact ")) {
    return { slashCommand: "compact", displayText: text.slice(9).trim() };
  }
  return { displayText: text };
}

function parseSubagentScopePaths(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === "string");
    }
  } catch {
    // ignore malformed json
  }
  return [];
}

function normalizeSubagentRole(raw: unknown): SubagentRole {
  const parsed = SubagentRoleSchema.safeParse(raw);
  return parsed.success ? parsed.data : "explore";
}

function normalizeSubagentStatus(raw: unknown): SubagentStatus {
  if (
    raw === "queued" ||
    raw === "running" ||
    raw === "completed" ||
    raw === "failed" ||
    raw === "aborted"
  ) {
    return raw;
  }
  return "completed";
}

export function subagentRowToCardData(row: AgentSubagentRow): SubagentCardData {
  const inputTokens = Math.max(0, row.input_tokens || 0);
  const cachedInputTokens = Math.min(
    inputTokens,
    Math.max(0, row.cached_input_tokens || 0)
  );
  const outputTokens = Math.max(0, row.output_tokens || 0);
  const totalTokens = inputTokens + outputTokens;
  const generationDurationMs = Math.max(0, row.generation_duration_ms || 0);
  const ttftMs = Math.max(0, row.ttft_ms || 0);
  const cacheHitRate = computeCacheHitRate(cachedInputTokens, inputTokens);
  const outputTokensPerSec = computeOutputTokensPerSec(
    outputTokens,
    generationDurationMs
  );

  return {
    subagentId: row.id,
    batchId: row.batch_id || row.id,
    role: normalizeSubagentRole(row.role),
    title: row.title,
    prompt: row.prompt,
    scopePaths: parseSubagentScopePaths(row.scope_paths),
    model: row.model || DEFAULT_MODEL_LABEL,
    status: normalizeSubagentStatus(row.status),
    stepCount: row.step_count || 0,
    toolCallCount: row.tool_call_count || 0,
    durationMs: row.duration_ms || 0,
    mutated: row.mutated === 1,
    ...(row.summary ? { summary: row.summary } : {}),
    ...(row.error_text ? { errorText: row.error_text } : {}),
    ...(totalTokens > 0
      ? {
          usage: {
            inputTokens,
            cachedInputTokens,
            cacheMissInputTokens: Math.max(0, inputTokens - cachedInputTokens),
            outputTokens,
            totalTokens,
            ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
            ...(generationDurationMs > 0 ? { generationDurationMs } : {}),
            ...(ttftMs > 0 ? { ttftMs } : {}),
            ...(outputTokensPerSec !== undefined ? { outputTokensPerSec } : {}),
          },
        }
      : {}),
  };
}

/**
 * 将 LangGraph Checkpointer 持久化保存的 BaseMessage 序列还原为前端 AI SDK UIMessage 数组，
 * 用于在侧边栏切换会话或刷新页面时恢复历史对话、工具调用、子代理卡片、implement.md 文档与澄清问答记录。
 */
export function hydrateCheckpointMessages(
  messages: BaseMessage[],
  threadId: string,
  opts?: { subagents?: AgentSubagentRow[] }
): CloudForgeUIMessage[] {
  const result: CloudForgeUIMessage[] = [];
  const toolOutputs = new Map<string, string>();
  const toolSubagentMeta = new Map<string, SubagentCardData>();
  const toolPlanSnapshots = new Map<string, PlanCardData>();
  const dbSubagentsById = new Map<string, SubagentCardData>();

  if (opts?.subagents) {
    for (const row of opts.subagents) {
      dbSubagentsById.set(row.id, subagentRowToCardData(row));
    }
  }

  for (const msg of messages) {
    if (ToolMessage.isInstance(msg)) {
      const callId = msg.tool_call_id;
      if (callId) {
        toolOutputs.set(
          callId,
          stripRepoContextReminders(extractMessageText(msg.content))
        );
        const rawSub = (
          msg.additional_kwargs as
            | { cloudforge_subagent?: Partial<SubagentCardData> }
            | undefined
        )?.cloudforge_subagent;
        if (rawSub && typeof rawSub === "object") {
          toolSubagentMeta.set(callId, {
            subagentId: rawSub.subagentId || callId,
            batchId: rawSub.batchId || callId,
            role: normalizeSubagentRole(rawSub.role),
            title: rawSub.title || "子代理任务",
            prompt: rawSub.prompt || "",
            scopePaths: Array.isArray(rawSub.scopePaths)
              ? rawSub.scopePaths
              : [],
            model: rawSub.model || DEFAULT_MODEL_LABEL,
            status: normalizeSubagentStatus(rawSub.status),
            stepCount:
              typeof rawSub.stepCount === "number" ? rawSub.stepCount : 0,
            toolCallCount:
              typeof rawSub.toolCallCount === "number"
                ? rawSub.toolCallCount
                : 0,
            durationMs:
              typeof rawSub.durationMs === "number" ? rawSub.durationMs : 0,
            mutated: Boolean(rawSub.mutated),
            ...(rawSub.summary ? { summary: rawSub.summary } : {}),
            ...(rawSub.errorText ? { errorText: rawSub.errorText } : {}),
            ...(rawSub.usage ? { usage: rawSub.usage } : {}),
          });
        }
        const rawPlanSnap = (
          msg.additional_kwargs as
            | { cloudforge_plan_snapshot?: unknown }
            | undefined
        )?.cloudforge_plan_snapshot;
        if (rawPlanSnap && typeof rawPlanSnap === "object") {
          const parsedSnap = UpdatePlanArgsSchema.safeParse(rawPlanSnap);
          if (parsedSnap.success) {
            toolPlanSnapshots.set(callId, {
              title: parsedSnap.data.title?.trim() || "执行计划",
              steps: parsedSnap.data.steps.map((s) => ({
                title: s.title.trim(),
                status: s.status,
              })),
            });
          }
        }
      }
    }
  }

  let currentAssistant: CloudForgeUIMessage | null = null;
  let currentUsageAccumulator: UsageAccumulator = createUsageAccumulator();
  let currentSubagentInputTokens = 0;
  let currentSubagentCachedInputTokens = 0;
  let currentSubagentOutputTokens = 0;
  let stepCounter = 0;

  const upsertPlanPart = (
    target: CloudForgeUIMessage,
    idHint: string,
    next: { title?: string; steps: PlanCardData["steps"] }
  ) => {
    const existingIdx = target.parts.findIndex((p) => p.type === "data-plan");
    const existingPart = existingIdx >= 0 ? target.parts[existingIdx] : null;
    const existingPlan =
      existingPart && existingPart.type === "data-plan" ? existingPart : null;
    const planPart = {
      type: "data-plan" as const,
      id: existingPlan?.id || idHint,
      data: {
        title: next.title?.trim() || existingPlan?.data.title || "执行计划",
        steps: next.steps.map((s) => ({
          title: s.title.trim(),
          status: s.status,
        })),
      },
    };
    if (existingIdx >= 0) {
      target.parts[existingIdx] = planPart;
    } else {
      target.parts.push(planPart);
    }
  };

  const flushAssistant = () => {
    if (currentAssistant && currentAssistant.parts.length > 0) {
      const usageSnapshot = currentUsageAccumulator.snapshot();
      if (usageSnapshot) {
        const hasSubagentUsage =
          currentSubagentInputTokens > 0 || currentSubagentOutputTokens > 0;
        currentAssistant.metadata = {
          ...currentAssistant.metadata,
          usage: hasSubagentUsage
            ? {
                ...usageSnapshot,
                subagentInputTokens: currentSubagentInputTokens,
                subagentCachedInputTokens: currentSubagentCachedInputTokens,
                subagentOutputTokens: currentSubagentOutputTokens,
              }
            : usageSnapshot,
        };
      }
      result.push(currentAssistant);
    }
    currentAssistant = null;
    currentUsageAccumulator = createUsageAccumulator();
    currentSubagentInputTokens = 0;
    currentSubagentCachedInputTokens = 0;
    currentSubagentOutputTokens = 0;
  };

  const ensureAssistant = (idHint: string): CloudForgeUIMessage => {
    if (!currentAssistant) {
      currentAssistant = {
        id: idHint,
        role: "assistant",
        metadata: {
          threadId,
          model: DEFAULT_MODEL_LABEL,
        },
        parts: [],
      };
      currentUsageAccumulator = createUsageAccumulator();
      currentSubagentInputTokens = 0;
      currentSubagentCachedInputTokens = 0;
      currentSubagentOutputTokens = 0;
    }
    return currentAssistant;
  };

  // 追踪当前回合的模式（用户消息的 /plan 前缀 → plan 模式），用于还原澄清卡片的 mode。
  // 历史消息里没有持久化 turnMode，只能按最近一条用户消息的命令前缀推断。
  let currentTurnMode: "agent" | "plan" = "agent";

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (ToolMessage.isInstance(msg)) continue;

    if (HumanMessage.isInstance(msg)) {
      const text = extractMessageText(msg.content).trim();
      const rawAttachments = msg.additional_kwargs?.cloudforge_attachments;
      const attachments: SerializedMessageAttachment[] = Array.isArray(
        rawAttachments
      )
        ? (rawAttachments.filter(
            (item): item is SerializedMessageAttachment =>
              Boolean(item && typeof item === "object" && "id" in item && "filename" in item)
          ) as SerializedMessageAttachment[])
        : [];

      // 跳过由 ensure_workspace / prepare_turn / finalize_plan 自动注入的内部提示消息
      if (
        (!text && attachments.length === 0) ||
        msg.additional_kwargs?.cloudforge_internal === true ||
        text.startsWith("[云端沙箱已就绪]") ||
        text.startsWith("[系统提示]")
      ) {
        continue;
      }

      flushAssistant();

      if (text.startsWith("[系统通知：用户已审阅并批准 implement.md 规划文档]")) {
        result.push({
          id: msg.id || `user-${threadId}-${i}`,
          role: "user",
          metadata: {
            threadId,
            isResumeAction: true,
            resumeAction: "approve_plan",
          },
          parts: [
            {
              type: "text",
              text: "已确认 implement.md 规划文档，开始在云端沙箱实施代码改动...",
            },
          ],
        });
        continue;
      }

      const { slashCommand, displayText } = parseLeadingSlashPrefix(text);
      currentTurnMode = slashCommand === "plan" ? "plan" : "agent";
      result.push({
        id: msg.id || `user-${threadId}-${i}`,
        role: "user",
        metadata: {
          threadId,
          ...(slashCommand ? { slashCommand } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        },
        parts: displayText ? [{ type: "text", text: displayText }] : [],
      });
      continue;
    }

    if (AIMessage.isInstance(msg)) {
      const target = ensureAssistant(msg.id || `assistant-${threadId}-${i}`);

      // PR 卡片还原：publishPrNode 会把 { prUrl, prNumber, workBranch } 写进
      // additional_kwargs.cloudforge_pr。以前 PR 信息只存在于正文文本里，
      // 刷新页面后右侧的 PR 卡片就消失了。
      const prMeta = (
        msg.additional_kwargs as
          | {
              cloudforge_pr?: {
                prUrl?: unknown;
                prNumber?: unknown;
                workBranch?: unknown;
              };
            }
          | undefined
      )?.cloudforge_pr;
      if (
        prMeta &&
        typeof prMeta.prUrl === "string" &&
        prMeta.prUrl.trim() &&
        typeof prMeta.prNumber === "number" &&
        Number.isFinite(prMeta.prNumber) &&
        typeof prMeta.workBranch === "string" &&
        prMeta.workBranch.trim()
      ) {
        target.parts.push({
          type: "data-pr",
          id: `pr-${threadId}-${i}`,
          data: {
            prUrl: prMeta.prUrl.trim(),
            prNumber: prMeta.prNumber,
            workBranch: prMeta.workBranch.trim(),
          },
        });
      }

      const compactionMeta = (
        msg.additional_kwargs as
          | { cloudforge_compaction?: CompactionCardData }
          | undefined
      )?.cloudforge_compaction;
      if (compactionMeta && typeof compactionMeta === "object") {
        target.parts.push({
          type: "data-compaction",
          id: `compaction-${threadId}-${i}`,
          data: compactionMeta,
        });
        continue;
      }

      const rawModelName = (
        msg.response_metadata as { model_name?: unknown } | undefined
      )?.model_name;
      if (typeof rawModelName === "string" && rawModelName.trim()) {
        target.metadata = {
          ...target.metadata,
          model: rawModelName.trim(),
        };
      }
      const stepUsage = extractStandardMessageUsage(msg);
      if (stepUsage) {
        const stepTiming = extractStandardMessageTiming(msg);
        currentUsageAccumulator.addStep(stepUsage, stepTiming);
      }
      const text = cleanTextAcrossProviders(
        extractMessageText(msg.content)
      ).trim();
      const synthPlanMeta = (
        msg.additional_kwargs as
          | {
              cloudforge_plan_doc?: {
                filename?: string;
                title?: string;
                summary?: string;
              };
            }
          | undefined
      )?.cloudforge_plan_doc;

      if (synthPlanMeta && text) {
        target.parts.push({
          type: "data-plan-doc",
          id: `plan-doc-synth-${threadId}-${i}`,
          data: {
            filename: "implement.md",
            title: synthPlanMeta.title?.trim() || "实施规划方案",
            summary:
              synthPlanMeta.summary?.trim() ||
              "已基于当前仓库代码现状生成 implement.md 实施规划文档。",
            content: text,
          },
        });
        continue;
      }

      const reasoningText =
        typeof (
          msg.additional_kwargs as { reasoning_content?: unknown } | undefined
        )?.reasoning_content === "string"
          ? (
              msg.additional_kwargs as { reasoning_content: string }
            ).reasoning_content.trim()
          : "";
      if (reasoningText) {
        target.parts.push({ type: "reasoning", text: reasoningText });
      }

      if (text) {
        target.parts.push({ type: "text", text });
      }

      const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      for (const call of toolCalls) {
        const callId = call.id || `tool-${i}-${stepCounter}`;
        const args = (call.args ?? {}) as Record<string, unknown>;

        if (call.name === "update_plan") {
          const toolOut = toolOutputs.get(callId);
          if (
            toolOut &&
            (toolOut.startsWith("当前处于 ") || toolOut.startsWith("参数错误："))
          ) {
            continue;
          }
          const parsed = UpdatePlanArgsSchema.safeParse(args);
          if (parsed.success) {
            upsertPlanPart(target, `plan-${threadId}-${i}`, {
              title: parsed.data.title,
              steps: parsed.data.steps,
            });
          }
          continue;
        }

        if (call.name === "submit_plan") {
          const toolOut = toolOutputs.get(callId);
          if (
            toolOut &&
            (toolOut.startsWith("当前处于 ") ||
              toolOut.startsWith("提交规划失败"))
          ) {
            continue;
          }
          const parsed = SubmitPlanArgsSchema.safeParse(args);
          if (parsed.success) {
            target.parts.push({
              type: "data-plan-doc",
              id: `plan-doc-${callId}`,
              data: {
                filename: "implement.md",
                title: parsed.data.title,
                summary: parsed.data.summary,
                content: parsed.data.content,
              },
            });
          }
          continue;
        }

        if (call.name === "ask_user_question") {
          const parsed = AskUserQuestionArgsSchema.safeParse(args);
          if (parsed.success) {
            const responseSummary = toolOutputs.get(callId);
            target.parts.push({
              type: "data-clarification",
              id: `clarification-${callId}`,
              data: {
                title: parsed.data.title?.trim() || "澄清问题",
                context: parsed.data.context?.trim() || undefined,
                questions: parsed.data.questions,
                mode: currentTurnMode,
                responseSummary,
              },
            });
          }
          continue;
        }

        if (call.name === "delegate_subagent") {
          const fromTool = toolSubagentMeta.get(callId);
          const fromDb = dbSubagentsById.get(callId);
          const merged = fromTool ?? fromDb;
          const toolOut = toolOutputs.get(callId);
          const syncedPlan = toolPlanSnapshots.get(callId);

          if (merged) {
            if (merged.usage) {
              currentSubagentInputTokens += Math.max(
                0,
                Math.floor(merged.usage.inputTokens || 0)
              );
              currentSubagentCachedInputTokens += Math.max(
                0,
                Math.floor(merged.usage.cachedInputTokens || 0)
              );
              currentSubagentOutputTokens += Math.max(
                0,
                Math.floor(merged.usage.outputTokens || 0)
              );
              currentUsageAccumulator.addAggregated(merged.usage, {
                includeTiming: false,
              });
            }
            target.parts.push({
              type: "data-subagent",
              id: `subagent-${callId}`,
              data: merged,
            });
            if (syncedPlan) {
              upsertPlanPart(target, `plan-${threadId}-${i}`, syncedPlan);
            }
            continue;
          }

          const parsed = DelegateSubagentArgsSchema.safeParse(args);
          if (parsed.success) {
            const isGuardRejected =
              typeof toolOut === "string" &&
              (toolOut.startsWith("当前处于 ") ||
                toolOut.startsWith("单批次最多") ||
                toolOut.startsWith("本轮子代理派发已达上限"));
            target.parts.push({
              type: "data-subagent",
              id: `subagent-${callId}`,
              data: {
                subagentId: callId,
                batchId: `batch-${i}`,
                role: parsed.data.role,
                title: parsed.data.title.trim(),
                prompt: parsed.data.prompt.trim(),
                scopePaths: parsed.data.scopePaths ?? [],
                model: DEFAULT_MODEL_LABEL,
                status: isGuardRejected
                  ? "failed"
                  : toolOut !== undefined
                    ? "completed"
                    : "aborted",
                stepCount: 0,
                toolCallCount: 0,
                durationMs: 0,
                ...(isGuardRejected && toolOut ? { errorText: toolOut } : {}),
                ...(!isGuardRejected && toolOut
                  ? { summary: toolOut.slice(0, 360) }
                  : {}),
              },
            });
            if (syncedPlan) {
              upsertPlanPart(target, `plan-${threadId}-${i}`, syncedPlan);
            }
            continue;
          }
        }

        stepCounter += 1;
        const argSummary = summarizeToolArgs(call.name, args);
        const title = [
          `#${stepCounter} ${call.name}`,
          argSummary ? `· ${argSummary}` : "",
        ]
          .filter(Boolean)
          .join(" ");

        const outputText = toolOutputs.get(callId);
        if (outputText !== undefined) {
          target.parts.push({
            type: "dynamic-tool",
            toolName: call.name,
            toolCallId: callId,
            title,
            state: "output-available",
            input: args,
            output: {
              text: outputText,
              durationMs: 0,
              step: stepCounter,
            },
          });
        } else {
          target.parts.push({
            type: "dynamic-tool",
            toolName: call.name,
            toolCallId: callId,
            title,
            state: "input-available",
            input: args,
          });
        }
      }
    }
  }

  flushAssistant();
  return result;
}
