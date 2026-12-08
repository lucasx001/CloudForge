import { AIMessageChunk } from "@langchain/core/messages";
import type { Command } from "@langchain/langgraph";
import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import {
  type CloudForgeUIMessage,
  type CloudForgeUIMessageChunk,
  type UsageInfo,
  summarizeToolArgs,
} from "@/lib/chat/types";
import {
  clearAgentTaskActiveRun,
  getAgentTaskById,
  updateAgentTaskStatus,
} from "@/lib/db";
import { extractChunkText, extractReasoningText } from "@/lib/llm/deepseek";
import { createDsmlStreamFilter } from "@/lib/llm/dsml";
import { redactSecrets } from "@/lib/sandbox/types";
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
  "collecting_diff",
]);

function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === "AbortError" ||
    err.message.toLowerCase().includes("aborted")
  );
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
        slashCommand: "none" | "plan";
        repoUrl?: string;
        baseBranch?: string;
      }
    | Command;
  onFatalError?: (err: Error) => void;
}

export interface StreamUnifiedAgentParams
  extends Omit<CreateUnifiedAgentUiStreamParams, "signal"> {
  req: Request;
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
  const effectiveToken = githubToken?.trim() || undefined;
  const secrets = [
    effectiveToken,
    effectiveToken ? encodeURIComponent(effectiveToken) : undefined,
    process.env.E2B_API_KEY,
    process.env.DEEPSEEK_API_KEY,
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
      let cleanedUpSandbox = false;
      let createdPr = false;
      let turnMode: AgentTurnMode | undefined;
      let usage: UsageInfo | undefined;

      // Track open text/reasoning blocks so tool calls & structured cards interleave in exact order
      let activeTextId: string | null = null;
      let activeReasoningId: string | null = null;
      const toolStepMap = new Map<string, number>();

      // 流式过滤 DeepSeek 可能泄漏的 DSML 工具调用原始标记（<｜DSML｜...> / <｜｜DSML｜｜...>）
      const textDsmlFilter = createDsmlStreamFilter();
      const reasoningDsmlFilter = createDsmlStreamFilter();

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
        const trailing = reasoningDsmlFilter.flush();
        if (trailing && activeReasoningId) {
          writer.write({
            type: "reasoning-delta",
            id: activeReasoningId,
            delta: trailing,
          });
        }
        if (!activeReasoningId) return;
        writer.write({ type: "reasoning-end", id: activeReasoningId });
        activeReasoningId = null;
      };

      const closeActiveText = () => {
        const trailing = textDsmlFilter.flush();
        if (trailing) {
          if (!activeTextId) {
            activeTextId = `text-${crypto.randomUUID()}`;
            writer.write({ type: "text-start", id: activeTextId });
          }
          writer.write({
            type: "text-delta",
            id: activeTextId,
            delta: trailing,
          });
        }
        if (!activeTextId) return;
        writer.write({ type: "text-end", id: activeTextId });
        activeTextId = null;
      };

      const closeActiveSegments = () => {
        closeActiveReasoning();
        closeActiveText();
      };

      try {
        writer.write({
          type: "start",
          messageMetadata: { model, threadId },
        });

        writer.write({
          type: "data-meta",
          data: { threadId, model, authMode },
          transient: true,
        });

        // langgraph的一切调用起点
        const unifiedGraph = await getUnifiedAgentGraph();
        const graphStream = await unifiedGraph.stream(input as never, {
          configurable: {
            thread_id: threadId,
            model,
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
                  model,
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
              if (customEvent.phase === "cleaning_up") {
                cleanedUpSandbox = true;
              }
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
              const argSummary = summarizeToolArgs(
                customEvent.name,
                customEvent.args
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
                input: customEvent.args,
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
                  workBranch: customEvent.workBranch,
                  baseBranch: customEvent.baseBranch,
                },
                transient: true,
              });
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

            const tokenDelta = redactSecrets(extractChunkText(chunk), secrets);
            const reasoningDelta = redactSecrets(
              extractReasoningText(chunk),
              secrets
            );

            if (chunk.usage_metadata) {
              usage = {
                inputTokens: chunk.usage_metadata.input_tokens,
                outputTokens: chunk.usage_metadata.output_tokens,
                totalTokens: chunk.usage_metadata.total_tokens,
              };
            }

            if (node === "agent") {
              if (reasoningDelta) {
                const safeReasoning = reasoningDsmlFilter.push(reasoningDelta);
                if (safeReasoning) {
                  emitReasoningDelta(safeReasoning);
                }
              }
              if (tokenDelta) {
                const safeText = textDsmlFilter.push(tokenDelta);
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
          return;
        }

        closeActiveSegments();

        if (!interrupted) {
          if (cleanedUpSandbox) {
            await updateAgentTaskStatus({
              id: threadId,
              status: createdPr ? "pr_open" : "completed",
              sandboxId: null,
            });
            await clearAgentTaskActiveRun({
              id: threadId,
              expectedRunId: runId,
            });
          } else {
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
        }

        writer.write({
          type: "finish",
          finishReason: "stop",
          messageMetadata: {
            model,
            threadId,
            ...(turnMode ? { turnMode } : {}),
            ...(usage ? { usage } : {}),
          },
        });
      } catch (err) {
        if (signal?.aborted || isAbortError(err)) {
          await clearAgentTaskActiveRun({
            id: threadId,
            expectedRunId: runId,
            status: "stopped",
          }).catch(() => {});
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

export function createUnifiedAgentUiStreamResponse({
  req,
  ...rest
}: StreamUnifiedAgentParams): Response {
  const stream = createUnifiedAgentUiStream({
    ...rest,
    signal: req.signal,
  });

  return createUIMessageStreamResponse({
    stream,
    headers: {
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
