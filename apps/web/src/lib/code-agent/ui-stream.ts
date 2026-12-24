import { AIMessageChunk } from "@langchain/core/messages";
import type { Command } from "@langchain/langgraph";
import { createUIMessageStream } from "ai";
import { getR2SecretsForRedaction } from "@/lib/attachments/r2-client";
import {
  type CloudForgeUIMessage,
  type CloudForgeUIMessageChunk,
  type SubagentCardData,
  type UsageInfo,
  summarizeToolArgs,
} from "@/lib/chat/types";
import {
  clearAgentTaskActiveRun,
  getAgentTaskById,
  updateAgentTaskStatus,
} from "@cloudforge/db";
import { createUsageAccumulator } from "@cloudforge/llm/message-utils";
import { getAllLlmSecrets, resolveLlmTarget } from "@cloudforge/llm/registry";
import { redactSecrets } from "@cloudforge/sandbox/types";
import {
  type AgentTurnMode,
  type UnifiedAgentCustomEvent,
  getUnifiedAgentGraph,
  normalizeInterruptPayload,
  resolveGraphRecursionLimit,
} from "@/lib/unified-agent/graph";

const TRANSIENT_STATUS_PHASES = new Set([
  "thinking",
  "planning",
  "coding",
  "compacting",
  "collecting_diff",
  // 以下三个 phase 在 LangGraph 节点的 interrupt() 之前发出：恢复执行时 LangGraph 会从节点开头重放，
  // 若走持久化分支（写入 message.parts），每次 resume 都会在历史消息里多留一条重复状态气泡。
  // 前端 store 的 awaiting_* 状态由 transient 的 data-interrupt 事件与数据库会话状态驱动，
  // 不依赖这些持久化状态 part，因此统一按 transient 交由 useChat({ onData }) 处理。
  "awaiting_clarification",
  "awaiting_plan_review",
  "awaiting_approval",
]);

function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === "AbortError" ||
    err.message.toLowerCase().includes("aborted")
  );
}

/**
 * 递归逐字段脱敏任意值（用于下发到 SSE 的工具入参）。
 * 注意：不能用 `JSON.stringify` 往返，secret 中含引号/换行时会被转义，导致 `redactSecrets` 匹配失败。
 */
function redactValueDeep(
  value: unknown,
  secrets: Array<string | undefined | null>
): unknown {
  if (typeof value === "string") {
    return redactSecrets(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValueDeep(item, secrets));
  }
  if (value && typeof value === "object") {
    const redacted: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(
      value as Record<string, unknown>
    )) {
      redacted[key] = redactValueDeep(item, secrets);
    }
    return redacted;
  }
  return value;
}

/** 对工具入参对象逐 key 递归脱敏（保留原始结构，不做序列化往返） */
function redactArgsDeep(
  args: Record<string, unknown>,
  secrets: Array<string | undefined | null>
): Record<string, unknown> {
  return redactValueDeep(args, secrets) as Record<string, unknown>;
}

export interface CreateUnifiedAgentUiStreamParams {
  signal?: AbortSignal;
  runId?: string;
  threadId: string;
  model: string;
  githubToken?: string;
  authMode?: "github_app" | "public";
  input:
    | {
        turnInput: string;
        slashCommand: "none" | "plan" | "subagent" | "compact";
        repoUrl?: string;
        baseBranch?: string;
        turnAttachmentIds?: string[];
      }
    | Command;
  onFatalError?: (err: Error) => void;
}

export function createUnifiedAgentUiStream({
  signal,
  runId,
  threadId,
  model,
  githubToken,
  authMode = "public",
  input,
  onFatalError,
}: CreateUnifiedAgentUiStreamParams): ReadableStream<CloudForgeUIMessageChunk> {
  const { provider, modelId } = resolveLlmTarget(model);
  const effectiveToken = githubToken?.trim() || undefined;
  const basicAuthSecret = effectiveToken
    ? Buffer.from(`x-access-token:${effectiveToken}`).toString("base64")
    : undefined;
  const secrets = [
    effectiveToken,
    effectiveToken ? encodeURIComponent(effectiveToken) : undefined,
    basicAuthSecret,
    process.env.E2B_API_KEY,
    ...getAllLlmSecrets(),
    ...getR2SecretsForRedaction(),
    process.env.GITHUB_APP_CLIENT_SECRET,
    process.env.TRIGGER_SECRET_KEY,
  ];

  return createUIMessageStream<CloudForgeUIMessage>({
    onError: (err) => {
      const rawMessage =
        err instanceof Error ? err.message : "Agent 执行失败";
      return redactSecrets(rawMessage, secrets);
    },
    async execute({ writer }) {
      let interrupted = false;
      let createdPr = false;
      let turnMode: AgentTurnMode | undefined;
      const usageAccumulator = createUsageAccumulator();
      // 按 message id 记录上一次上报的用量签名，用于识别重复上报（见下方 stepUsage 处）
      const lastUsageSignatureByMessageId = new Map<string, string>();
      let subagentInputTokens = 0;
      let subagentCachedInputTokens = 0;
      let subagentOutputTokens = 0;

      const buildUsageSnapshot = (): UsageInfo | undefined => {
        const base = usageAccumulator.snapshot();
        if (!base) return undefined;
        const hasSubagentUsage =
          subagentInputTokens > 0 || subagentOutputTokens > 0;
        return hasSubagentUsage
          ? {
              ...base,
              subagentInputTokens,
              subagentCachedInputTokens,
              subagentOutputTokens,
            }
          : base;
      };

      /** 终态 chunk 里附带当前累计用量（无数据时不写该字段） */
      const usageMetadataField = (): { usage?: UsageInfo } => {
        const snapshot = buildUsageSnapshot();
        return snapshot ? { usage: snapshot } : {};
      };

      const emitUsageMetadata = () => {
        const snapshot = buildUsageSnapshot();
        if (!snapshot) return;
        writer.write({
          type: "message-metadata",
          messageMetadata: {
            model: modelId,
            threadId,
            ...(turnMode ? { turnMode } : {}),
            usage: snapshot,
          },
        });
      };

      // Track open text/reasoning blocks so tool calls & structured cards interleave in exact order
      let activeTextId: string | null = null;
      let activeReasoningId: string | null = null;
      const toolStepMap = new Map<string, number>();
      const subagentCards = new Map<string, SubagentCardData>();

      // 由对应 LlmProvider 提供的有状态流式解析器（屏蔽不同厂商思考块字段与协议过滤差异）
      const streamParser = provider.createStreamParser();

      // Reconcile live checklist (update_plan) & implement.md doc (submit_plan) in-place per turn
      const livePlanPartId = `plan-${crypto.randomUUID()}`;
      const planDocPartId = `plan-doc-${crypto.randomUUID()}`;

      const emitReasoningDelta = (delta: string) => {
        if (!delta) return;
        closeActiveText();
        if (!activeReasoningId) {
          activeReasoningId = `reasoning-${crypto.randomUUID()}`;
          writer.write({
            type: "reasoning-start",
            id: activeReasoningId,
          });
        }
        writer.write({
          type: "reasoning-delta",
          id: activeReasoningId,
          delta,
        });
      };

      const emitTextDelta = (delta: string) => {
        if (!delta) return;
        closeActiveReasoning();
        if (!activeTextId) {
          activeTextId = `text-${crypto.randomUUID()}`;
          writer.write({ type: "text-start", id: activeTextId });
        }
        writer.write({
          type: "text-delta",
          id: activeTextId,
          delta,
        });
      };

      const closeActiveReasoning = () => {
        if (!activeReasoningId) return;
        writer.write({ type: "reasoning-end", id: activeReasoningId });
        activeReasoningId = null;
      };

      const closeActiveText = () => {
        if (!activeTextId) return;
        writer.write({ type: "text-end", id: activeTextId });
        activeTextId = null;
      };

      const closeActiveSegments = () => {
        const trailing = streamParser.flush();
        if (trailing.reasoningDelta) {
          emitReasoningDelta(redactSecrets(trailing.reasoningDelta, secrets));
        }
        if (trailing.textDelta) {
          emitTextDelta(redactSecrets(trailing.textDelta, secrets));
        }
        closeActiveReasoning();
        closeActiveText();
      };

      try {
        writer.write({
          type: "start",
          messageMetadata: { model: modelId, threadId },
        });

        writer.write({
          type: "data-meta",
          data: { threadId, model: modelId, authMode },
          transient: true,
        });

        // langgraph的一切调用起点
        const unifiedGraph = await getUnifiedAgentGraph();
        const graphStream = await unifiedGraph.stream(input as never, {
          configurable: {
            thread_id: threadId,
            model: modelId,
            ...(runId ? { parentRunId: runId } : {}),
            ...(effectiveToken ? { githubToken: effectiveToken } : {}),
          },
          recursionLimit: resolveGraphRecursionLimit(),
          streamMode: ["custom", "messages", "updates"],
          ...(signal ? { signal } : {}),
        });

        for await (const [mode, payload] of graphStream) {
          if (signal?.aborted) break;

          if (mode === "custom") {
            const customEvent = payload as UnifiedAgentCustomEvent;

            if (customEvent.type === "turn_mode") {
              turnMode = customEvent.mode;
              writer.write({
                type: "data-turn-mode",
                data: { mode: customEvent.mode },
                transient: true,
              });
              writer.write({
                type: "message-metadata",
                messageMetadata: {
                  model: modelId,
                  threadId,
                  turnMode: customEvent.mode,
                },
              });
              continue;
            }

            if (customEvent.type === "plan_updated") {
              closeActiveSegments();
              writer.write({
                type: "data-plan",
                id: livePlanPartId,
                data: {
                  title: redactSecrets(customEvent.title, secrets),
                  steps: customEvent.steps.map((s) => ({
                    title: redactSecrets(s.title, secrets),
                    status: s.status,
                  })),
                },
                // 将JS对象转换为sse stream；前端再针对该stream进行解析
              });
              continue;
            }

            if (customEvent.type === "plan_doc_ready") {
              closeActiveSegments();
              writer.write({
                type: "data-plan-doc",
                id: planDocPartId,
                data: {
                  filename: customEvent.filename,
                  title: redactSecrets(customEvent.title, secrets),
                  summary: redactSecrets(customEvent.summary, secrets),
                  content: redactSecrets(customEvent.content, secrets),
                },
              });
              continue;
            }

            if (customEvent.type === "clarification_asked") {
              closeActiveSegments();
              writer.write({
                type: "data-clarification",
                id: `clarification-${crypto.randomUUID()}`,
                data: {
                  title: redactSecrets(customEvent.title, secrets),
                  context: customEvent.context
                    ? redactSecrets(customEvent.context, secrets)
                    : undefined,
                  questions: customEvent.questions,
                  mode: customEvent.mode,
                },
              });
              continue;
            }

            if (customEvent.type === "status") {
              const safeMessage = redactSecrets(customEvent.message, secrets);
              if (TRANSIENT_STATUS_PHASES.has(customEvent.phase)) {
                writer.write({
                  type: "data-status",
                  data: { phase: customEvent.phase, message: safeMessage },
                  transient: true,
                });
              } else {
                closeActiveSegments();
                writer.write({
                  type: "data-status",
                  data: { phase: customEvent.phase, message: safeMessage },
                });
              }
              continue;
            }

            if (customEvent.type === "repo_context_ready") {
              writer.write({
                type: "data-repo-context",
                data: customEvent.summary,
                transient: true,
              });
              continue;
            }

            if (customEvent.type === "context_status") {
              writer.write({
                type: "data-context-status",
                data: customEvent.data,
                transient: true,
              });
              continue;
            }

            if (customEvent.type === "context_compacted") {
              closeActiveSegments();
              writer.write({
                type: "data-compaction",
                id: `compaction-${crypto.randomUUID()}`,
                data: {
                  ...customEvent.data,
                  summary: redactSecrets(customEvent.data.summary, secrets),
                  ...(customEvent.data.focusInstruction
                    ? {
                        focusInstruction: redactSecrets(
                          customEvent.data.focusInstruction,
                          secrets
                        ),
                      }
                    : {}),
                },
              });
              continue;
            }

            if (customEvent.type === "sandbox_ready") {
              await updateAgentTaskStatus({
                id: threadId,
                status: "running",
                baseBranch: customEvent.baseBranch,
                workBranch: customEvent.workBranch,
                sandboxId: customEvent.sandboxId,
              });
              writer.write({
                type: "data-sandbox",
                data: {
                  sandboxId: customEvent.sandboxId,
                  repoFullName: customEvent.repoFullName,
                  baseBranch: customEvent.baseBranch,
                  workBranch: customEvent.workBranch,
                },
                transient: true,
              });
              continue;
            }

            if (customEvent.type === "tool_start") {
              closeActiveSegments();
              toolStepMap.set(customEvent.callId, customEvent.step);
              // 入参必须先脱敏再下发：`run_command` 的命令串可能带有凭证 URL / token。
              const safeArgs = redactArgsDeep(customEvent.args, secrets);
              const argSummary = summarizeToolArgs(
                customEvent.name,
                safeArgs
              );
              const title = [
                `#${customEvent.step} ${customEvent.name}`,
                argSummary ? `· ${argSummary}` : "",
              ]
                .filter(Boolean)
                .join(" ");

              writer.write({
                type: "tool-input-available",
                toolCallId: customEvent.callId,
                toolName: customEvent.name,
                input: safeArgs,
                dynamic: true,
                title,
              });
              continue;
            }

            if (customEvent.type === "tool_end") {
              const safeOutput = redactSecrets(customEvent.output, secrets);
              if (customEvent.isError) {
                writer.write({
                  type: "tool-output-error",
                  toolCallId: customEvent.callId,
                  errorText: safeOutput || "工具执行失败",
                  dynamic: true,
                });
              } else {
                writer.write({
                  type: "tool-output-available",
                  toolCallId: customEvent.callId,
                  output: {
                    text: safeOutput,
                    durationMs: customEvent.durationMs,
                    step: toolStepMap.get(customEvent.callId) ?? 0,
                  },
                  dynamic: true,
                });
              }
              continue;
            }

            if (customEvent.type === "diff_ready") {
              writer.write({
                type: "data-diff",
                data: {
                  changedFiles: customEvent.changedFiles,
                  diff: redactSecrets(customEvent.diff, secrets),
                  branchChangedFiles: customEvent.branchChangedFiles,
                  branchDiff: redactSecrets(customEvent.branchDiff, secrets),
                  unpushedCommitCount: customEvent.unpushedCommitCount,
                  branchCommitCount: customEvent.branchCommitCount,
                  ...(customEvent.suggestedCommitMessage
                    ? {
                        suggestedCommitMessage: redactSecrets(
                          customEvent.suggestedCommitMessage,
                          secrets
                        ),
                      }
                    : {}),
                  workBranch: customEvent.workBranch,
                  baseBranch: customEvent.baseBranch,
                },
                transient: true,
              });
              continue;
            }

            if (customEvent.type === "subagent_start") {
              closeActiveSegments();
              const card: SubagentCardData = {
                subagentId: customEvent.subagentId,
                batchId: customEvent.batchId,
                role: customEvent.role,
                title: redactSecrets(customEvent.title, secrets),
                prompt: redactSecrets(customEvent.prompt, secrets),
                scopePaths: customEvent.scopePaths,
                model: customEvent.model,
                status: "queued",
                stepCount: 0,
                toolCallCount: 0,
                currentAction: "排队等待执行...",
                durationMs: 0,
              };
              subagentCards.set(customEvent.subagentId, card);
              writer.write({
                type: "data-subagent",
                id: `subagent-${customEvent.subagentId}`,
                data: card,
              });
              continue;
            }

            if (customEvent.type === "subagent_progress") {
              const prev = subagentCards.get(customEvent.subagentId);
              if (prev) {
                const updated: SubagentCardData = {
                  ...prev,
                  status: customEvent.status,
                  stepCount: customEvent.stepCount,
                  toolCallCount: customEvent.toolCallCount,
                  currentAction: redactSecrets(
                    customEvent.currentAction,
                    secrets
                  ),
                  durationMs: customEvent.elapsedMs,
                };
                subagentCards.set(customEvent.subagentId, updated);
                writer.write({
                  type: "data-subagent",
                  id: `subagent-${customEvent.subagentId}`,
                  data: updated,
                });
              }
              continue;
            }

            if (customEvent.type === "subagent_trace_event") {
              const ev = customEvent.event;
              const safeEvent =
                ev.kind === "reasoning_delta" || ev.kind === "text_delta"
                  ? { ...ev, delta: redactSecrets(ev.delta, secrets) }
                  : ev.kind === "tool_end"
                    ? { ...ev, output: redactSecrets(ev.output, secrets) }
                    : ev;
              writer.write({
                type: "data-subagent-trace",
                data: {
                  subagentId: customEvent.subagentId,
                  event: safeEvent,
                },
                transient: true,
              });
              continue;
            }

            if (customEvent.type === "subagent_end") {
              const prev = subagentCards.get(customEvent.subagentId);
              if (prev) {
                const updated: SubagentCardData = {
                  ...prev,
                  status: customEvent.status,
                  stepCount: customEvent.stepCount,
                  toolCallCount: customEvent.toolCallCount,
                  currentAction: undefined,
                  durationMs: customEvent.durationMs,
                  mutated: customEvent.mutated,
                  summary: customEvent.summary
                    ? redactSecrets(customEvent.summary, secrets)
                    : undefined,
                  errorText: customEvent.errorText
                    ? redactSecrets(customEvent.errorText, secrets)
                    : undefined,
                  usage: customEvent.usage,
                };
                subagentCards.set(customEvent.subagentId, updated);
                writer.write({
                  type: "data-subagent",
                  id: `subagent-${customEvent.subagentId}`,
                  data: updated,
                });
              }
              if (customEvent.usage) {
                subagentInputTokens += Math.max(
                  0,
                  Math.floor(customEvent.usage.inputTokens || 0)
                );
                subagentCachedInputTokens += Math.max(
                  0,
                  Math.floor(customEvent.usage.cachedInputTokens || 0)
                );
                subagentOutputTokens += Math.max(
                  0,
                  Math.floor(customEvent.usage.outputTokens || 0)
                );
                // 并行子代理仅合并 Token 与缓存命中统计，不混入主 Agent 的解码耗时，保持主链路 tok/s 口径纯净
                usageAccumulator.addAggregated(customEvent.usage, {
                  includeTiming: false,
                });
                emitUsageMetadata();
              }
              continue;
            }

            if (customEvent.type === "pr_created") {
              closeActiveSegments();
              createdPr = true;
              await updateAgentTaskStatus({
                id: threadId,
                status: "pr_open",
                prUrl: customEvent.prUrl,
                prNumber: customEvent.prNumber,
              });
              writer.write({
                type: "data-pr",
                data: {
                  prUrl: customEvent.prUrl,
                  prNumber: customEvent.prNumber,
                  workBranch: customEvent.workBranch,
                  ...(customEvent.updated ? { updated: true } : {}),
                },
              });
              continue;
            }

            continue;
          }

          if (mode === "messages") {
            const [chunk, metadata] = payload;
            if (!AIMessageChunk.isInstance(chunk)) continue;
            const node =
              metadata && typeof metadata.langgraph_node === "string"
                ? metadata.langgraph_node
                : "";

            const stepUsage = provider.extractMessageUsage(chunk);
            if (stepUsage) {
              const stepTiming = provider.extractMessageTiming(chunk);
              // 同一条 message 的 usage 可能被重复上报（chunk 重放 / resume 回放）：
              // 值与上一次完全相同则跳过，避免同一份用量被累加两次。
              const chunkId =
                typeof chunk.id === "string" && chunk.id ? chunk.id : "";
              const usageSignature = `${stepUsage.inputTokens}:${stepUsage.outputTokens}:${stepUsage.totalTokens}:${stepUsage.cachedInputTokens}`;
              const isReplay =
                Boolean(chunkId) &&
                lastUsageSignatureByMessageId.get(chunkId) === usageSignature;
              if (!isReplay) {
                if (chunkId) {
                  lastUsageSignatureByMessageId.set(chunkId, usageSignature);
                }
                if (usageAccumulator.addStep(stepUsage, stepTiming)) {
                  emitUsageMetadata();
                }
              }
            }

            if (node === "agent") {
              const { reasoningDelta, textDelta } =
                streamParser.pushChunk(chunk);
              if (reasoningDelta) {
                const safeReasoning = redactSecrets(reasoningDelta, secrets);
                if (safeReasoning) {
                  emitReasoningDelta(safeReasoning);
                }
              }
              if (textDelta) {
                const safeText = redactSecrets(textDelta, secrets);
                if (safeText) {
                  emitTextDelta(safeText);
                }
              }
            }
            continue;
          }

          if (mode === "updates" && payload && typeof payload === "object") {
            const record = payload as Record<string, unknown>;
            if (
              "__interrupt__" in record &&
              Array.isArray(record.__interrupt__)
            ) {
              const first = record.__interrupt__[0] as
                | { value?: unknown }
                | undefined;
              const normalizedInterrupt = normalizeInterruptPayload(
                first?.value
              );
              if (normalizedInterrupt) {
                closeActiveSegments();
                interrupted = true;

                const nextDbStatus =
                  normalizedInterrupt.kind === "clarification"
                    ? "awaiting_clarification"
                    : normalizedInterrupt.kind === "plan_review"
                      ? "awaiting_plan_review"
                      : "awaiting_approval";

                await clearAgentTaskActiveRun({
                  id: threadId,
                  expectedRunId: runId,
                  status: nextDbStatus,
                });

                writer.write({
                  type: "data-interrupt",
                  data: {
                    threadId,
                    payload: normalizedInterrupt,
                  },
                  transient: true,
                });
              }
            }
          }
        }

        if (signal?.aborted) {
          await clearAgentTaskActiveRun({
            id: threadId,
            expectedRunId: runId,
            status: "stopped",
          }).catch(() => {});
          // 取消路径同样必须写终态 chunk：否则前端依赖 finish 结束流式态，
          // 消息会永久停在「生成中」，同时缺少 messageMetadata（turnMode / usage）。
          writer.write({
            type: "finish",
            finishReason: "interrupted",
            messageMetadata: {
              model: modelId,
              threadId,
              ...(turnMode ? { turnMode } : {}),
              ...usageMetadataField(),
            },
          });
          return;
        }

        closeActiveSegments();

        if (!interrupted) {
          let finalStatus = createdPr ? "pr_open" : "ready";
          if (!createdPr) {
            const existing = await getAgentTaskById(threadId).catch(() => null);
            if (
              existing?.pr_number &&
              existing.status !== "pr_merged" &&
              existing.status !== "pr_closed"
            ) {
              finalStatus = "pr_open";
            }
          }
          await clearAgentTaskActiveRun({
            id: threadId,
            expectedRunId: runId,
            status: finalStatus,
          });
        }

        const finalUsage = buildUsageSnapshot();
        writer.write({
          type: "finish",
          finishReason: "stop",
          messageMetadata: {
            model: modelId,
            threadId,
            ...(turnMode ? { turnMode } : {}),
            ...(finalUsage ? { usage: finalUsage } : {}),
          },
        });
      } catch (err) {
        if (signal?.aborted || isAbortError(err)) {
          await clearAgentTaskActiveRun({
            id: threadId,
            expectedRunId: runId,
            status: "stopped",
          }).catch(() => {});
          // 同取消路径：补写终态 chunk，避免前端消息卡在「生成中」
          writer.write({
            type: "finish",
            finishReason: "interrupted",
            messageMetadata: {
              model: modelId,
              threadId,
              ...(turnMode ? { turnMode } : {}),
              ...usageMetadataField(),
            },
          });
          return;
        }
        closeActiveSegments();
        await clearAgentTaskActiveRun({
          id: threadId,
          expectedRunId: runId,
          status: "failed",
        }).catch(() => {});
        const safeErr = redactSecrets(
          err instanceof Error ? err.message : "Agent 执行失败",
          secrets
        );
        const safeError = new Error(safeErr);
        onFatalError?.(safeError);
        throw safeError;
      }
    },
  });
}
